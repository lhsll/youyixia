// Inject every native IO function. No real mail, Keychain, cache or model access.
import { Script } from 'scripting'
import { MailChatSource } from './mail-chat-source'
import type { MailChatSourceIO } from './mail-chat-source'
import { MailChatError } from './mail-chat-runtime'
import { MAIL_CHAT_LIMITS, mailChatReference } from './mail-chat-core'
import { externalCacheId } from './mail-cache-bridge'
import type { ExternalAccount, ExternalMessage, ExternalFolder } from './external-types'
import type { UnifiedMail } from './aggregate-inbox'
import { unifiedKey } from './aggregate-inbox'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('FAIL: ' + label); checks.push(label) }
const plan = { query: 'fixture', filter: 'all', intent: 'question', folder: 'inbox', depth: 'recent' } as const
function account(n: number, provider: ExternalAccount['provider'] = 'imap'): ExternalAccount { return { id: 'a' + n, provider, name: '合成' + n, address: `a${n}@example.test`, readOnly: true, createdAt: 0 } }
function message(id: string, accountId?: string): ExternalMessage { return { id, accountId, folderId: 'inbox', subject: 'fixture', fromAddress: 'fixture@example.test', isRead: false, isFlagged: false, hasAttachments: false, bodyText: '合成正文' } }
function header(n: number, source = 'external:a1'): UnifiedMail { return { key: unifiedKey(source, 'inbox', String(n)), sourceId: source, sourceKind: source.startsWith('seek:') ? 'seek' : 'external', mailboxId: source.startsWith('seek:') ? 1 : undefined, accountId: source.startsWith('external:') ? source.slice(9) : undefined, provider: 'imap', accountLabel: '合成', folderId: 'inbox', messageId: String(n), subject: 'fixture', fromAddress: 'fixture@example.test', snippet: '', receivedAt: new Date(1700000000000 + n * 1000).toISOString(), isRead: false, isFlagged: false } }
function fixture() {
  const calls = { headerScopes: [] as string[][], options: [] as Array<{ account: string; folderId: string; cursor?: string }>, seekOptions: [] as Array<{ folder?: string; folderId?: number; offset?: number; mailboxId?: number }>, folders: 0, special: [] as string[], list: [] as string[], body: [] as string[], headers: 0, seek: 0, readSeek: 0, limits: [] as number[], nativeTouches: 0 }
  const state = { key: 'synthetic-key', epoch: 1, generation: 'g1', failed: '', cached: [] as UnifiedMail[], next: false, directory: [{ id: 'archive-id', name: 'Archive', searchUse: 'archive' }, { id: 'trash-id', name: 'Trash', searchUse: 'trash' }] as ExternalFolder[], seekDirectory: [{ id: 9, name: '归档' }], onList: () => {} }
  const io: MailChatSourceIO = {
    getKey: () => state.key, seekScope: key => 'seek-scope:' + key, generation: () => state.generation,
    headers: async (scopes, limit) => { calls.headerScopes.push(scopes); calls.headers++; calls.limits.push(limit || 0); return state.cached.slice(0, limit) },
    listSeekFolders: async () => { calls.folders++; return state.seekDirectory },
    listSeek: async params => { calls.seek++; calls.seekOptions.push(params || {}); state.onList(); return { data: [{ id: calls.seek, mailboxId: params?.mailboxId || 1, folderId: params?.folderId, fromAddress: 'fixture@example.test', subject: 'fixture', isRead: false }] } },
    readSeek: async id => { calls.readSeek++; return { id, mailboxId: 1, fromAddress: 'fixture@example.test', subject: 'fixture', bodyText: '合成 Seek 正文', isRead: false } },
    seekHeader: mail => ({ ...header(mail.id, 'seek:' + mail.mailboxId), folderId: mail.folderId == null ? 'inbox' : String(mail.folderId), seekMail: mail }),
    external: { cacheScope: id => { if (id === state.failed) throw new Error('PRIVATE_AUTH_ERROR'); return id + ':' + state.epoch }, inbox: async () => ({ id: 'inbox', name: 'INBOX' }), folders: async () => { calls.folders++; return state.directory }, specialFolder: async (_, kind) => { calls.special.push(kind); return { id: kind + '-id', name: kind, searchUse: kind } }, list: async (id, options, cancelled) => { calls.list.push(id); calls.options.push({ account: id, ...options }); if (cancelled?.()) throw new Error('cancelled'); state.onList(); return { items: [{ ...message('1', id), folderId: options.folderId }], nextCursor: state.next ? 'more' : undefined } }, getForReader: async (id, folder, messageId) => { calls.body.push(id + ':' + folder + ':' + messageId); return { ...message(messageId, id), folderId: folder } } },
  }
  return { io, calls, state }
}
async function rejects(action: () => Promise<unknown>, label: string) { try { await action() } catch (error) { check(error instanceof MailChatError && error.code === 'stale', label); return }; throw new Error('expected stale: ' + label) }
async function main() {
  {
    const { io, calls } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1), account(2)], sourceFilter: 'external:a2' }, io)
    const found = await source.lookup(plan, () => true)
    check(calls.list.join(',') === 'a2' && found.items.length === 1 && found.items[0].accountId === 'a2', 'selected account only, even with duplicate provider ID')
    check(calls.limits[0] === MAIL_CHAT_LIMITS.cachedHeaders, 'cache header read uses the configured bounded budget')
    check(await source.read(found.items[0], () => true) === '合成正文' && calls.body[0].startsWith('a2:'), 'body read uses the full account-folder-message identity')
    await rejects(() => source.read(header(1, 'external:a1'), () => true), 'foreign source read rejected')
    check(calls.body.length === 1, 'foreign source causes no additional read')
  }
  {
    const { io, calls } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: Array.from({ length: MAIL_CHAT_LIMITS.accounts + 3 }, (_, n) => account(n + 1)), sourceFilter: 'all' }, io)
    const found = await source.lookup(plan, () => true)
    check(calls.list.length === MAIL_CHAT_LIMITS.accounts, 'account cap holds across a larger mailbox set')
    check(found.notes.some(note => note.includes('3 个账户本次完全未查询')), 'omitted account coverage disclosed')
  }
  {
    const { io, calls, state } = fixture(); state.failed = 'a2'; state.next = true
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1), account(2)], sourceFilter: 'all' }, io)
    const found = await source.lookup(plan, () => true)
    check(calls.list.length === 1 && found.items.length === 1, 'one unreadable account does not suppress healthy account')
    check(found.notes.some(note => note.includes('未能完成')) && found.notes.some(note => note.includes('更多历史')), 'partial failure and one-page limit disclosed')
    check(!JSON.stringify(found).includes('PRIVATE_AUTH_ERROR'), 'raw auth failure not exposed')
  }
  {
    const { io, calls, state } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    state.epoch++
    check(!source.current(), 'credential epoch invalidates snapshot')
    await rejects(() => source.lookup(plan, () => true), 'epoch replacement fails before mail IO')
    check(calls.list.length === 0 && calls.headers === 0, 'stale scope has zero list/cache reads')
  }
  {
    const { io, calls, state } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    state.onList = () => { state.generation = 'g2' }
    await rejects(() => source.lookup(plan, () => true), 'cache generation change after provider await discards results')
    check(calls.body.length === 0, 'invalidated lookup never reads body')
  }
  {
    const { io, calls } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    await rejects(() => source.lookup(plan, () => false), 'cancelled caller rejected before IO')
    check(!calls.headers && !calls.list.length, 'cancelled caller zero IO')
  }
  {
    const { io, calls, state } = fixture(); state.cached = [header(1, 'external:foreign')]
    const source = new MailChatSource({ items: [header(2, 'external:foreign')], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup(plan, () => true)
    check(found.items.every(item => item.sourceId === 'external:a1'), 'cache and loaded rows from foreign accounts excluded')
    check(calls.list.length === 1, 'foreign local rows do not expand server scope')
  }
  {
    const { io } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1, 'microsoft')], sourceFilter: 'all' }, io)
    const found = await source.lookup(plan, () => true)
    check(found.notes.some(note => note.includes('Graph 服务端搜索') && note.includes('无法在本地补足')), 'Microsoft server/local search boundary disclosed')
    check(!found.notes.some(note => note.includes('仅搜索主题')), 'no stale subject-only claim survives the provider upgrade')
  }
  {
    const { io, calls, state } = fixture()
    const source = new MailChatSource({ items: [], boxes: [{ id: 1, address: 'fixture@example.test' }], accounts: [], sourceFilter: 'seek:1' }, io)
    const found = await source.lookup(plan, () => true)
    check(calls.seek === 1 && calls.list.length === 0 && found.items[0].mailboxId === 1, 'Seek search pins mailbox')
    check(calls.headers === 0 && found.notes.some(note => note.includes('未读取本地邮件头缓存')), 'Seek-only lookup neither reads local headers nor claims cache coverage')
    check(await source.read(found.items[0], () => true) === '合成 Seek 正文', 'Seek detail pinning works')
    state.key = 'replaced'
    await rejects(() => source.read(found.items[0], () => true), 'Seek credential replacement prevents body read')
    check(calls.readSeek === 1, 'replaced Seek key cannot initiate another read')
  }
  {
    const { io, calls } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [], sourceFilter: 'all' }, io)
    const found = await source.lookup(plan, () => true)
    check(found.items.length === 0 && found.notes.some(note => note.includes('没有可查询')), 'empty account setup reported honestly')
    check(calls.headers === 0 && calls.list.length === 0 && calls.seek === 0, 'no accounts means no cache or mail reads')
  }
  {
    const { io, calls, state } = fixture()
    state.cached = [header(90), { ...header(91), folderId: 'trash-id' }]
    const source = new MailChatSource({ items: [header(92)], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    check(!calls.list.length && !calls.folders, 'opening source does not discover folders or fetch mail')
    const found = await source.lookup({ ...plan, folder: 'trash' }, () => true)
    check(calls.options.length === 1 && calls.options[0].folderId === 'trash-id' && calls.folders === 1, 'trash lookup resolves the real folder before listing')
    check(found.items.every(item => item.folderId === 'trash-id') && found.items.some(item => item.messageId === '91'), 'trash excludes loaded/cached inbox and includes only verified-location cache')
    check(found.items.every(item => item.folderLabel === '回收箱：Trash'), 'trash references carry the real human-readable folder')
    await source.read(found.items[0], () => true)
    check(calls.body[0].includes(':trash-id:'), 'trash body reads preserve selected folder identity')
  }
  {
    const { io, calls } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    await source.lookup({ ...plan, folder: 'all' }, () => true)
    check(calls.folders === 1 && calls.options.map(option => option.folderId).sort().join(',') === 'archive-id,inbox,trash-id', 'combined lookup resolves directory once and queries inbox plus exactly two real roles')
  }
  {
    const { io, calls } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1, 'microsoft')], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'archive' }, () => true)
    check(calls.special.join(',') === 'archive' && calls.folders === 0 && calls.options[0].folderId === 'archive-id', 'Graph uses locale-independent special-folder resolver, never folder display-name guessing')
    check(found.items[0].folderLabel === '归档：archive', 'Graph archive location displayed with its real name')
  }
  {
    const { io, calls } = fixture()
    const source = new MailChatSource({ items: [], boxes: [{ id: 1, address: 'fixture@example.test' }, { id: 2, address: 'fixture2@example.test' }], accounts: [], sourceFilter: 'all' }, io)
    await source.lookup({ ...plan, folder: 'all' }, () => true)
    check(calls.folders === 1 && calls.seek === 10, 'Seek all-folder scope resolves one shared directory and queries five locations per mailbox')
    check(calls.seekOptions.filter(option => option.folderId === 9).length === 2 && calls.seekOptions.filter(option => option.folder === 'trash').length === 2, 'Seek uses numeric archive folder_id and documented trash enum, never status archived')
    check(calls.seekOptions.filter(option => option.folder === 'sent').length === 2 && calls.seekOptions.filter(option => option.folder === 'spam').length === 2, 'Seek sent and spam built-ins are part of the default all-folder scope')
    check(calls.seekOptions.every(option => option.mailboxId === 1 || option.mailboxId === 2), 'every Seek location stays pinned to a mailbox')
  }
  {
    const { io, calls, state } = fixture(); state.directory = []; state.seekDirectory = []
    const source = new MailChatSource({ items: [], boxes: [{ id: 1, address: 'fixture@example.test' }], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'archive' }, () => true)
    check(!calls.list.length && !calls.seek && found.items.length === 0, 'missing archive does not fall back to inbox or create folder')
    check(found.notes.some(note => note.includes('2 个账户位置') && note.includes('不会创建')), 'missing selected locations explicitly disclosed')
  }
  {
    const { io, calls, state } = fixture(); state.directory.push({ id: 'ambiguous-archive', name: 'Another', searchUse: 'archive' })
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'archive' }, () => true)
    check(!calls.list.length && found.notes.some(note => note.includes('未能完成')), 'ambiguous archive fails closed instead of taking first folder')
  }
  {
    const { io, state } = fixture(); state.directory = [{ id: 'gmail-all', name: 'All Mail', searchUse: 'all' }]
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1, 'gmail')], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'archive' }, () => true)
    check(found.items[0]?.folderLabel?.includes('非纯归档') && found.notes.some(note => note.includes('不能据此断言')), 'Gmail All Mail is honestly labelled, never asserted to be archived-only')
  }
  {
    const { io, calls } = fixture()
    let index = 0
    io.external.list = async (id, options) => {
      index++; calls.options.push({ account: id, ...options })
      if (index === 1) return { items: [], nextCursor: 'scan-boundary-1' }
      return { items: [{ ...message(String(index), id), folderId: options.folderId }], nextCursor: index < 3 ? 'scan-boundary-2' : undefined }
    }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, depth: 'history' }, () => true)
    check(calls.options.length === 3 && calls.options[1].cursor === 'scan-boundary-1' && calls.options[2].cursor === 'scan-boundary-2', 'history follows at most three provider-bound cursors, even after empty sparse-search page')
    check(found.items.length === 2, 'older matches survive an empty first scan window')
  }
  {
    const { io, calls } = fixture()
    io.external.folders = async () => { throw new Error('PRIVATE_DIRECTORY_ERROR') }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'all' }, () => true)
    check(found.items.length === 0 && found.notes.some(note => note.includes('文件夹目录未能完整读取')) && !JSON.stringify(found).includes('PRIVATE_DIRECTORY_ERROR'), 'unreadable all-folder directory is disclosed without raw provider errors')
    check(calls.list.length === 0 && calls.headers === 1, 'unreadable directory performs no guessed folder list read but still reports cache coverage')
  }
  {
    const { io, calls } = fixture()
    let index = 0
    io.external.list = async (id, options) => {
      index++; calls.list.push(id)
      return index === 1 ? { items: [], nextCursor: 'older' } : { items: Array.from({ length: 150 }, (_, n) => ({ ...message(String(n), id), subject: n === 149 ? 'fixture' : 'not relevant', fromAddress: 'other@example.test', folderId: options.folderId })) }
    }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, depth: 'history' }, () => true)
    check(found.items.some(item => item.messageId === '149'), '150-header IMAP continuation is not silently truncated to the first-page size')
    check(calls.list.length === 2, 'history stops at exhausted cursor')
  }
  {
    const { io, calls } = fixture()
    io.external.list = async (id, options) => { calls.list.push(id); return { items: [{ ...message('1', id), folderId: options.folderId }], nextCursor: 'loop' } }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, depth: 'history' }, () => true)
    check(calls.list.length === 2 && found.notes.some(note => note.includes('未能完成')), 'repeated cursor fails selected location without infinite backfill')
  }
  {
    const { io, calls } = fixture()
    io.listSeek = async options => { calls.seekOptions.push(options || {}); return { data: [{ id: (options?.offset || 0) + 1, mailboxId: 1, fromAddress: 'f@example.test', subject: 'fixture' }], pagination: { total: 4, offset: options?.offset || 0, limit: 1 } } }
    const source = new MailChatSource({ items: [], boxes: [{ id: 1, address: 'fixture@example.test' }], accounts: [], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, depth: 'history' }, () => true)
    check(calls.seekOptions.map(option => option.offset).join(',') === '0,1,2', 'Seek history advances bounded offsets without skipping')
    check(found.notes.some(note => note.includes('更多历史')), 'remaining Seek history disclosed after three-page limit')
  }
  {
    const { io, calls } = fixture()
    io.external.list = async (id, options) => { calls.list.push(id); return { items: [{ ...message('1', id), folderId: 'foreign-folder' }] } }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'trash' }, () => true)
    check(found.items.length === 0 && found.notes.some(note => note.includes('未能完成')), 'foreign-folder server rows rejected before becoming references')
  }
  {
    const { io, calls } = fixture()
    io.external.list = async (id, options) => { calls.options.push({ account: id, ...options }); return { items: [], nextCursor: String(calls.options.length) } }
    const source = new MailChatSource({ items: [], boxes: [], accounts: Array.from({ length: 6 }, (_, n) => account(n + 1)), sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'all', depth: 'history' }, () => true)
    const locations = 18, wanted = Math.min(MAIL_CHAT_LIMITS.remotePages, locations * MAIL_CHAT_LIMITS.historyPages)
    check(calls.options.length === wanted, 'global page budget holds across six accounts and all their real locations')
    check(new Set(calls.options.map(option => option.account + option.folderId)).size === 18, 'fair first round covers every selected location before historical backfill')
    check(wanted < locations * MAIL_CHAT_LIMITS.historyPages
      ? found.notes.some(note => note.includes('总检索预算'))
      : found.notes.some(note => note.includes('更多历史')), 'truncated or depth-limited coverage explicitly disclosed')
  }
  {
    const { io, calls, state } = fixture()
    io.external.folders = async () => { state.generation = 'new'; return state.directory }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    await rejects(() => source.lookup({ ...plan, folder: 'archive' }, () => true), 'scope change during folder discovery aborts lookup')
    check(calls.list.length === 0, 'stale discovery cannot start any mail-list read')
  }
  {
    const { io } = fixture()
    io.headers = async () => { throw new Error('PRIVATE_CACHE_ERROR') }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup(plan, () => true)
    check(found.items.length === 1 && found.notes.some(note => note.includes('缓存请求未完成')) && !JSON.stringify(found).includes('PRIVATE_CACHE_ERROR'), 'injected header throw preserves healthy server results with sanitized coverage (not native cache observability)')
  }
  {
    const { io, calls } = fixture()
    const cachedExternal = header(990)
    io.headers = async scopes => { calls.headerScopes.push(scopes); return scopes.some(scope => scope.startsWith('seek-scope:')) ? Array.from({ length: 400 }, (_, n) => header(n, 'seek:1')) : [cachedExternal] }
    const source = new MailChatSource({ items: [...Array.from({ length: 500 }, (_, n) => header(n, 'seek:1')), header(991)], boxes: [{ id: 1, address: 'fixture@example.test' }], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup(plan, () => true)
    check(calls.headerScopes[0].join(',') === 'a1:1', 'narrow Seek scopes cannot consume the external cache budget')
    check(found.items.some(item => item.messageId === '990') && found.items.some(item => item.messageId === '991'), 'same-range external cache and loaded rows survive preceding Seek rows')
  }
  {
    const { io } = fixture()
    io.headers = async () => []
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup(plan, () => true)
    check(found.notes.some(note => note.includes('缓存关闭或不可用') && note.includes('不能据此认定')), 'empty best-effort native cache is not claimed to prove no local mail')
  }
  {
    const { io, calls, state } = fixture()
    state.directory = [
      { id: 'archive-id', name: 'Archive', searchUse: 'archive' },
      { id: 'trash-id', name: 'Trash', searchUse: 'trash' },
      { id: 'receipts-id', name: 'Receipts' },
      { id: 'junk-id', name: 'Junk', specialUse: 'junk' },
      { id: 'hidden-id', name: 'Hidden', selectable: false },
    ]
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'all' }, () => true)
    check(calls.folders === 1 && calls.options.map(option => option.folderId).sort().join(',') === 'archive-id,inbox,junk-id,receipts-id,trash-id', 'all scope searches every selectable folder and excludes noselect')
    check(found.items.some(item => item.folderLabel === 'Receipts') && found.items.some(item => item.folderLabel === '垃圾邮件：Junk'), 'custom and junk locations keep their real labels')
    check(found.notes.some(note => note.includes('已连接账户已枚举的可选文件夹') && note.includes('5 个查询位置')), 'all-folder coverage count reported')
  }
  {
    const { io, calls, state } = fixture()
    state.directory = [
      { id: 'all-id', name: 'All Mail', searchUse: 'all' },
      { id: 'archive-id', name: 'Archive', searchUse: 'archive' },
      { id: 'label-id', name: 'Receipts' },
      { id: 'trash-id', name: 'Trash', searchUse: 'trash' },
      { id: 'junk-id', name: 'Junk', specialUse: 'junk' },
      { id: 'hidden-id', name: 'Hidden', selectable: false },
    ]
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1, 'gmail')], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'all' }, () => true)
    check(calls.options.map(option => option.folderId).sort().join(',') === 'all-id,archive-id,inbox,junk-id,label-id,trash-id', 'All Mail is searched with every label/custom folder, never assumed to cover them')
    check(calls.options.length === 6 && found.notes.some(note => note.includes('1 个账户含“全部邮件”') && note.includes('逐目录检索以防漏扫')), 'All Mail duplication is disclosed as a deliberate no-omission choice')
  }
  {
    const { io, calls, state } = fixture()
    state.cached = [
      { ...header(900, 'external:a1'), folderId: 'unlisted-folder' },
      { ...header(901, 'seek:1'), mailboxId: 1, folderId: 'inbox' },
      { ...header(902, 'external:foreign'), folderId: 'elsewhere' },
    ]
    const source = new MailChatSource({ items: [{ ...header(903, 'external:a1'), folderId: 'loaded-elsewhere' }], boxes: [{ id: 1, address: 'fixture@example.test' }], accounts: [account(1)], sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'all' }, () => true)
    check(calls.headerScopes[0].slice().sort().join(',') === 'a1:1,seek-scope:synthetic-key', 'all-folder cache reads both external and Seek shared scopes once')
    check(found.items.some(item => item.messageId === '900' && item.folderLabel === '本地缓存（位置未核实）'), 'cached mail from an unenumerated folder stays in the all-folder scope with an honest label')
    check(found.items.some(item => item.messageId === '901' && item.folderLabel === '本地缓存（位置未核实）'), 'Seek cache folderId inbox fallback is not claimed to be the system inbox')
    check(found.items.some(item => item.messageId === '903' && item.folderLabel === '当前已加载（位置未核实）'), 'already loaded rows from unknown locations stay searchable')
    check(found.items.every(item => item.sourceId !== 'external:foreign'), 'foreign cached rows never widen the all-folder scope')
  }
  {
    const { io } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    check(source.refreshAfterOwnMutation([]) === false, 'empty refresh is refused')
    check(source.refreshAfterOwnMutation(['external:missing']) === false, 'unknown source refresh is refused without widening targets')
  }
  {
    const { io, state } = fixture()
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    state.generation = 'g2'
    check(!source.current(), 'own mutation generation change makes the snapshot stale first')
    check(source.refreshAfterOwnMutation(['external:a1']), 'confirmed own mutation refreshes an unchanged target scope')
    check(source.current(), 'refreshed snapshot is current again')
    const found = await source.lookup(plan, () => true)
    check(found.items.length === 1, 'lookup works after confirmed own-mutation refresh')
    state.epoch++
    check(!source.refreshAfterOwnMutation(['external:a1']), 'replaced credential scope is never tolerated by refresh')
    check(!source.current(), 'replaced credential remains stale after refresh attempt')
    await rejects(() => source.lookup(plan, () => true), 'stale replaced credential still blocks mail IO after refresh attempt')
  }
  {
    const { io, state } = fixture()
    const source = new MailChatSource({ items: [], boxes: [{ id: 1, address: 'fixture@example.test' }, { id: 2, address: 'fixture2@example.test' }], accounts: [], sourceFilter: 'all' }, io)
    state.generation = 'g2'
    check(source.refreshAfterOwnMutation(['seek:1']), 'one Seek target refresh succeeds for a shared credential scope')
    check(source.current(), 'all Seek targets sharing the refreshed scope stay consistent')
    state.key = 'replaced'
    check(!source.refreshAfterOwnMutation(['seek:1']), 'replaced Seek credential scope is not refreshed')
    check(!source.current(), 'replaced Seek credential remains stale')
  }
  {
    const { io, calls, state } = fixture()
    state.directory = Array.from({ length: 10 }, (_, n) => ({ id: 'custom-' + n, name: 'Folder ' + n }))
    const source = new MailChatSource({ items: [], boxes: [], accounts: Array.from({ length: MAIL_CHAT_LIMITS.accounts + 2 }, (_, n) => account(n + 1)), sourceFilter: 'all' }, io)
    const found = await source.lookup({ ...plan, folder: 'all' }, () => true)
    const locations = MAIL_CHAT_LIMITS.accounts * 11, searched = Math.min(MAIL_CHAT_LIMITS.remotePages, locations)
    check(calls.options.length === searched, 'page budget bounds a very large all-folder directory')
    check(found.notes.some(note => note.includes(`未查询 ${locations - searched} 个位置`)), 'unsearched all-folder locations are counted exactly')
    check(found.notes.some(note => note.includes('不代表邮件不存在')), 'budget truncation never becomes a negative-existence claim')
  }
  {
    const { io, calls } = fixture(), long = '历史邮件完整段落。'.repeat(800) + '\n完整正文末尾：FULL-BODY-END'
    const request: Array<{ account: string; folder: string; id: string; force: boolean; priority?: string }> = []
    const png = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,32,0,0,0,32])
    io.external.getForReader = async (accountId, folderId, id, force = false, priority, cancelled) => {
      check(!cancelled?.(), 'full reader receives a live cancellation predicate')
      request.push({ account: accountId, folder: folderId, id, force, priority })
      return { ...message(id, accountId), folderId, bodyText: long, bodyHtml: '<p>完整 HTML 正文</p><img src="cid:fixture">', attachments: [{ id: 'inline-1', filename: 'fixture.png', contentType: 'image/png', size: png.length, contentId: 'fixture', related: true, isInline: true, content: png }] }
    }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1), account(2)], sourceFilter: 'external:a2' }, io)
    const item = { ...header(7, 'external:a2'), folderId: 'receipts-id', folderLabel: 'Receipts' }, reference = mailChatReference(item, long), snapshot = JSON.stringify(reference)
    const full = await source.readFull(reference.item, () => true)
    check(full.plainText === long && full.plainText.endsWith('FULL-BODY-END') && full.plainText.length > 4000, 'full body is not limited to the AI 4000-character excerpt')
    check(full.mail.bodyHtml?.includes('完整 HTML') && full.inlineImages?.fixture?.startsWith('data:image/png;base64,'), 'full reader preserves HTML and bounded inline CID image data')
    check(full.renderContext?.scope === 'a2:1' && full.renderContext.generation === 'g1' && full.renderContext.id === externalCacheId('receipts-id', '7'), 'full render cache uses captured account scope, generation and custom folder-message composite ID')
    check(request[0].account === 'a2' && request[0].folder === 'receipts-id' && request[0].id === '7' && request[0].priority === 'interactive' && !request[0].force, 'opening a custom-folder result reads its own identity, not inbox or the first account')
    await source.readFull(item, () => true, true)
    check(request[1].force, 'explicit full reader retry forces a fresh provider read')
    check(JSON.stringify(reference) === snapshot && reference.truncated && reference.excerpt.length === 4000, 'full reading never expands or mutates the AI reference snapshot')
    check(!full.mail.isRead && !calls.list.length && !calls.seek, 'full read does not mark read, re-search or perform a write')
    await rejects(() => source.readFull({ ...item, accountId: 'a1' }, () => true), 'full reader rejects account mismatch before IO')
    await rejects(() => source.readFull({ ...item, sourceKind: 'seek' }, () => true), 'full reader rejects kind mismatch before IO')
    await rejects(() => source.readFull({ ...item, folderId: '' }, () => true), 'full reader rejects absent folder before IO')
    await rejects(() => source.readFull(item, () => false), 'closed full reader is rejected before IO')
    check(request.length === 2, 'invalid or closed full reader causes zero extra provider reads')
  }
  {
    const { io } = fixture()
    io.external.getForReader = async (accountId, folderId, id) => ({ ...message(id, accountId), folderId, bodyText: undefined, bodyHtml: '<h2>纯 HTML 历史邮件</h2><p>没有纯文本也能看完整内容。</p>' })
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    const full = await source.readFull(header(1), () => true)
    check(full.plainText.includes('没有纯文本也能看完整内容。') && !!full.mail.bodyHtml, 'HTML-only source exposes both safe text fallback and original HTML')
  }
  {
    const { io, state } = fixture()
    let cancelled: (() => boolean) | undefined
    io.external.getForReader = async (accountId, folderId, id, _force, _priority, cancel) => { cancelled = cancel; state.generation = 'g2'; return { ...message(id, accountId), folderId } }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    await rejects(() => source.readFull(header(1), () => true), 'generation change during full provider read discards its complete body')
    check(cancelled?.(), 'provider cancellation observes captured scope becoming stale')
  }
  {
    const { io } = fixture(); let alive = true
    io.external.getForReader = async (accountId, folderId, id) => { alive = false; return { ...message(id, accountId), folderId } }
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    await rejects(() => source.readFull(header(1), () => alive), 'closing reader during provider await discards late complete body')
  }
  for (const field of ['accountId', 'folderId', 'id'] as const) {
    const { io } = fixture()
    io.external.getForReader = async (accountId, folderId, id) => ({ ...message(id, accountId), folderId, [field]: 'foreign' })
    const source = new MailChatSource({ items: [], boxes: [], accounts: [account(1)], sourceFilter: 'all' }, io)
    await rejects(() => source.readFull(header(1), () => true), 'full reader rejects returned external ' + field + ' mismatch')
  }
  {
    const { io, calls } = fixture(), long = 'Seek 历史正文。'.repeat(800) + 'SEEK-FULL-END'
    const forces: boolean[] = []
    io.readSeek = async (id, force = false) => { calls.readSeek++; forces.push(force); return { id, mailboxId: 1, subject: '完整 Seek 邮件', fromAddress: 'fixture@example.test', bodyText: long, bodyHtml: '<p>完整 Seek 正文</p>', isRead: false, createdAt: '2026-01-02T03:04:05Z' } }
    const source = new MailChatSource({ items: [], boxes: [{ id: 1, address: 'fixture@example.test' }], accounts: [], sourceFilter: 'all' }, io)
    const full = await source.readFull(header(1, 'seek:1'), () => true, true)
    check(full.plainText === long && full.mail.bodyHtml?.includes('完整 Seek') && full.plainText.endsWith('SEEK-FULL-END'), 'Seek complete text and HTML survive the full reader port')
    check(full.mail.receivedAt === '2026-01-02T03:04:05Z' && full.renderContext?.id === '1' && full.renderContext.scope === 'seek-scope:synthetic-key', 'Seek full reader keeps creation-date fallback and its own render cache identity')
    check(forces[0] && full.mail.isRead === false, 'Seek retry forwards force without marking read')
    await rejects(() => source.readFull({ ...header(1, 'seek:1'), mailboxId: 2 }, () => true), 'Seek full reader rejects mailbox mismatch before IO')
    await rejects(() => source.readFull({ ...header(1, 'seek:1'), messageId: 'not-a-number' }, () => true), 'Seek full reader rejects invalid ID before IO')
    check(calls.readSeek === 1, 'invalid Seek full references cause no additional IO')
    await rejects(() => source.readFull({ ...header(1, 'seek:1'), key: 'forged-key' }, () => true), 'Seek full reader rejects a key not bound to source, folder and message')
    check(calls.readSeek === 1, 'forged Seek key causes zero body reads')
    io.readSeek = async id => { calls.readSeek++; return { id, mailboxId: 1, folderId: 7, subject: 'moved', fromAddress: 'fixture@example.test' } }
    await rejects(() => source.readFull(header(1, 'seek:1'), () => true), 'Seek full reader rejects a message moved out of the captured folder')
    check(calls.readSeek === 2, 'moved Seek message is read once then rejected, never returned as the old location')
    io.readSeek = async id => { calls.readSeek++; return { id, mailboxId: 2, subject: 'foreign', fromAddress: 'fixture@example.test' } }
    await rejects(() => source.readFull(header(1, 'seek:1'), () => true), 'Seek full reader rejects returned mailbox mismatch')
  }
  Script.exit({ suite: 'mail-chat-source-offline', passed: checks.length, checks, keychainAccesses: 0, storageAccesses: 0, nativeCacheReads: 0, liveMailReads: 0, networkRequests: 0, mutations: 0 })
}
main().catch(error => { console.error(String(error)); Script.exit({ suite: 'mail-chat-source-offline', failed: true, error: String(error) }) })
