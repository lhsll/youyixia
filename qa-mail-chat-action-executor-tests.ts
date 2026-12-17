// Fully offline QA for the confirmed mail-chat action executor. Every read and
// write is injected; this file never opens a socket or touches user mail.
import { Script } from 'scripting'
import { MailChatActionExecutor } from './mail-chat-actions'
import type { MailChatActionIO, MailChatActionRunOptions } from './mail-chat-actions'
import { InboxActionGate } from './inbox-actions'
import type { InboxActionPorts } from './inbox-actions'
import { seekUnified, externalUnified } from './aggregate-inbox'
import type { UnifiedMail } from './aggregate-inbox'
import { SeekMailError } from './api'
import type { Folder, Mail, Mailbox } from './api'
import type { ExternalAccount, ExternalMessage } from './external-types'
import type { MailChatActionKind, MailChatPendingAction } from './mail-chat-action-core'
import type { MailChatReference } from './mail-chat-core'

const checks: string[] = []
function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); checks.push(name) }

const BOXES: Mailbox[] = [{ id: 1, address: 'one@example.com' }, { id: 2, address: 'two@example.com' }]
const BASE: Mail = { id: 7, mailboxId: 1, folderId: null, fromAddress: 'sender@example.com', fromName: 'Sender', subject: '设计更新', isRead: false, isFlagged: false, status: 'inbox' }
function mailAt(folderId: number | null = null, extra: Partial<Mail> = {}): Mail { return { ...BASE, folderId, ...extra } }
function seekItem(folderId: number | null = null, id = 7, mailboxId = 1, extra: Partial<Mail> = {}): UnifiedMail { return seekUnified(mailAt(folderId, { id, mailboxId, ...extra }), BOXES) }

const ACCOUNT: ExternalAccount = { id: 'a'.repeat(32), provider: 'imap', name: 'Offline', address: 'offline@example.com', readOnly: false, createdAt: 1, imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 } }
const EXT_MAIL: ExternalMessage = { accountId: ACCOUNT.id, id: '5:7', folderId: 'imap:SU5CT1g', fromAddress: 'sender@example.com', fromName: 'Sender', subject: '外部邮件', isRead: false, isFlagged: false, hasAttachments: false }
const EXT = externalUnified(ACCOUNT, EXT_MAIL)

function reference(item: UnifiedMail): MailChatReference { return { item, excerpt: '', bodyAvailable: false, truncated: false } }
function action(kind: MailChatActionKind, items: UnifiedMail[]): MailChatPendingAction { return { kind, references: items.map(reference) } }
function options(events: string[], overrides: Partial<MailChatActionRunOptions> = {}): MailChatActionRunOptions {
  return {
    current: () => true,
    changed: ids => { events.push('changed:' + ids.join(',')) },
    confirmCreateSeekArchive: async () => true,
    ...overrides,
  }
}
function changedCalls(events: string[]): string[] { return events.filter(value => value.startsWith('changed:')) }

type IOFakes = {
  getSeek?: (id: number) => Promise<Mail>
  setSeekRead?: (id: number, read: boolean) => Promise<void>
  setSeekFlag?: (id: number, flagged: boolean) => Promise<void>
  moveSeek?: (id: number, folderId: number | null) => Promise<void>
  listSeekFolders?: () => Promise<Folder[]>
  getExternal?: (accountId: string, folderId: string, id: string) => Promise<ExternalMessage>
  setExternalFlags?: (accountId: string, folderId: string, id: string, patch: { isRead?: boolean; isFlagged?: boolean }) => Promise<ExternalMessage>
  gate?: InboxActionGate
  portsFor?: (item: UnifiedMail, accounts: ExternalAccount[]) => InboxActionPorts | undefined
}
type Calls = {
  events: string[]
  seekGets: number
  seekReads: Array<{ id: number; read: boolean }>
  seekFlags: Array<{ id: number; flagged: boolean }>
  moves: Array<{ id: number; folderId: number | null }>
  folderLists: number
  externalGets: number
  externalPatches: Array<{ accountId: string; folderId: string; id: string; patch: { isRead?: boolean; isFlagged?: boolean } }>
}
function makeIO(fakes: IOFakes = {}): { io: MailChatActionIO; calls: Calls } {
  const calls: Calls = { events: [], seekGets: 0, seekReads: [], seekFlags: [], moves: [], folderLists: 0, externalGets: 0, externalPatches: [] }
  const io: MailChatActionIO = {
    getSeek: async id => { calls.seekGets++; calls.events.push(`get:${id}`); if (fakes.getSeek) return await fakes.getSeek(id); throw new Error('unexpected seek get') },
    setSeekRead: async (id, read) => { calls.seekReads.push({ id, read }); calls.events.push(`read:${id}:${String(read)}`); if (fakes.setSeekRead) await fakes.setSeekRead(id, read) },
    setSeekFlag: async (id, flagged) => { calls.seekFlags.push({ id, flagged }); calls.events.push(`flag:${id}:${String(flagged)}`); if (fakes.setSeekFlag) await fakes.setSeekFlag(id, flagged) },
    moveSeek: async (id, folderId) => { calls.moves.push({ id, folderId }); calls.events.push(`move:${id}:${String(folderId)}`); if (fakes.moveSeek) await fakes.moveSeek(id, folderId) },
    listSeekFolders: async () => { calls.folderLists++; calls.events.push('list'); if (fakes.listSeekFolders) return await fakes.listSeekFolders(); throw new Error('unexpected folder list') },
    getExternal: async (accountId, folderId, id) => { calls.externalGets++; calls.events.push(`extGet:${id}`); if (fakes.getExternal) return await fakes.getExternal(accountId, folderId, id); throw new Error('unexpected external get') },
    setExternalFlags: async (accountId, folderId, id, patch) => { calls.externalPatches.push({ accountId, folderId, id, patch }); calls.events.push(`extFlags:${id}:${Object.keys(patch).join(',')}`); if (fakes.setExternalFlags) return await fakes.setExternalFlags(accountId, folderId, id, patch); return { ...EXT_MAIL, ...patch } },
    gate: fakes.gate || new InboxActionGate(),
    portsFor: fakes.portsFor,
  }
  return { io, calls }
}

type SeekPortState = { mail: Mail; folder: number | null; folders: Folder[]; deletes: number; moves: Array<{ id: number; folderId: number }>; events: string[] }
function seekPorts(state: SeekPortState, overrides: Partial<InboxActionPorts> = {}): InboxActionPorts {
  return {
    getSeek: async id => { state.events.push(`gateGet:${id}`); return { ...state.mail, folderId: state.folder } },
    readSeek: async () => { throw new Error('unexpected seek read') },
    deleteSeek: async id => { state.deletes++; state.events.push(`gateDelete:${id}`) },
    listSeekFolders: async () => state.folders,
    createSeekFolder: async () => { throw new Error('unexpected folder create') },
    moveSeek: async (id, folderId) => { state.moves.push({ id, folderId }); state.events.push(`gateMove:${folderId}`); state.folder = folderId },
    moveExternal: async () => { throw new Error('unexpected external move') },
    ...overrides,
  }
}
function externalPorts(events: string[], overrides: Partial<InboxActionPorts> = {}): InboxActionPorts {
  return {
    getSeek: async () => { throw new Error('unexpected seek get') },
    readSeek: async () => { throw new Error('unexpected seek read') },
    deleteSeek: async () => { throw new Error('unexpected seek delete') },
    listSeekFolders: async () => { throw new Error('unexpected seek list') },
    createSeekFolder: async () => { throw new Error('unexpected seek create') },
    moveSeek: async () => { throw new Error('unexpected seek move') },
    moveExternal: async (accountId, folderId, id, target) => { events.push(`external:${accountId}:${folderId}:${id}:${target}`) },
    ...overrides,
  }
}

async function main() {
  /* ---------------- flags: Seek and external ---------------- */
  {
    const first = seekItem(null, 7, 1), second = seekItem(null, 8, 2)
    const readState = new Map<number, boolean>([[7, false], [8, false]])
    const { io, calls } = makeIO({
      getSeek: async id => mailAt(null, { id, mailboxId: id === 7 ? 1 : 2, isRead: readState.get(id) === true }),
      setSeekRead: async (id, read) => { readState.set(id, read) },
    })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [first, second]), [], options(events))
    check(outcome.consumed && outcome.text.includes('2 封邮件标为已读'), 'markRead completes two explicit Seek sources')
    check(calls.seekReads.length === 2 && calls.seekReads.every(value => value.read === true), 'markRead writes only through setRead with true')
    check(calls.seekGets === 4, 'each message is fresh-read before and after its Seek flag write')
    check(changedCalls(events).join('|') === 'changed:seek:1|changed:seek:2', 'changed receives each exact source id after every write')
    check(calls.events.indexOf('get:7') < calls.events.indexOf('read:7:true') && calls.events.indexOf('read:7:true') < calls.events.indexOf('get:8'), 'batch is strictly sequential per source')
    check(!calls.seekFlags.length && !calls.moves.length, 'markRead never touches flags or folders')
  }
  {
    const { io, calls } = makeIO({ getExternal: async () => ({ ...EXT_MAIL }) })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('markUnread', [EXT]), [ACCOUNT], options(events))
    check(outcome.consumed && outcome.text.includes('标为未读'), 'external markUnread completes')
    check(calls.externalGets === 1 && calls.externalPatches.length === 1, 'external flags fresh-read then patch once')
    check(calls.externalPatches[0]?.accountId === ACCOUNT.id && calls.externalPatches[0]?.folderId === EXT.folderId && calls.externalPatches[0]?.id === EXT.messageId, 'external patch receives exact account, folder and message')
    check(calls.externalPatches[0]?.patch.isRead === false && calls.externalPatches[0]?.patch.isFlagged === undefined, 'markUnread sends only isRead=false')
    check(changedCalls(events).join('|') === 'changed:' + EXT.sourceId, 'external write refreshes its source capture')
  }
  {
    let flagged = false
    const { io, calls } = makeIO({ getSeek: async () => mailAt(null, { isFlagged: flagged }), setSeekFlag: async (_id, value) => { flagged = value } })
    const outcome = await new MailChatActionExecutor(io).run(action('star', [seekItem()]), [], options([]))
    check(outcome.consumed && calls.seekFlags.length === 1 && calls.seekFlags[0]?.flagged === true, 'star reuses setFlag with true and passes read-back')
  }
  {
    const { io, calls } = makeIO({ getExternal: async () => ({ ...EXT_MAIL }) })
    await new MailChatActionExecutor(io).run(action('unstar', [EXT]), [ACCOUNT], options([]))
    check(calls.externalPatches[0]?.patch.isFlagged === false, 'unstar sends only isFlagged=false to external service')
  }

  /* ---------------- static refusal before any IO ---------------- */
  {
    const { io, calls } = makeIO()
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [EXT]), [{ ...ACCOUNT, readOnly: true }], options([]))
    check(!outcome.consumed && outcome.text.includes('只读'), 'read-only account is refused without claiming success')
    check(calls.seekGets === 0 && calls.externalGets === 0 && calls.seekReads.length === 0 && calls.externalPatches.length === 0, 'read-only refusal performs no IO')
  }
  {
    const forged = { ...seekItem(), key: 'forged-key' }
    const { io, calls } = makeIO()
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [forged]), [], options([]))
    check(!outcome.consumed && outcome.text.includes('复合身份'), 'forged composite key is refused')
    check(calls.seekGets === 0, 'invalid identity never reaches a fresh read')
  }
  {
    const { io } = makeIO()
    const items = Array.from({ length: 9 }, () => seekItem())
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', items), [], options([]))
    check(!outcome.consumed && outcome.text.includes('最多'), 'more than eight sources is refused before IO')
  }
  {
    const item = seekItem()
    const { io, calls } = makeIO()
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [item, item]), [], options([]))
    check(!outcome.consumed && outcome.text.includes('重复'), 'duplicate source is refused before IO')
    check(calls.seekGets === 0, 'duplicate source performs no IO')
  }
  {
    const { io, calls } = makeIO()
    const outcome = await new MailChatActionExecutor(io).run(action('reply', [seekItem()]), [], options([]))
    check(!outcome.consumed && outcome.text.includes('主界面'), 'non-executable handoff kind is not executed here')
    check(calls.seekGets === 0, 'handoff kinds perform no mail IO')
  }
  {
    const extMove = { ...EXT }
    const { io, calls } = makeIO()
    const outcome = await new MailChatActionExecutor(io).run(action('move', [extMove]), [ACCOUNT], options([]))
    check(!outcome.consumed && outcome.text.includes('原生文件夹') && outcome.text.includes('官方客户端'), 'external move reports the native-folder/official-client handoff')
    check(calls.externalGets === 0 && calls.moves.length === 0, 'unsupported external move is never faked')
  }

  /* ---------------- archive and delete through InboxActionGate ---------------- */
  {
    const item = seekItem()
    const state: SeekPortState = { mail: mailAt(), folder: null, folders: [{ id: 42, name: '归档' }], deletes: 0, moves: [], events: [] }
    const { io, calls } = makeIO({ getSeek: async () => mailAt(state.folder, { id: 7 }), portsFor: () => seekPorts(state) })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('archive', [item]), [], options(events))
    check(outcome.consumed && outcome.text.includes('已归档 1 封'), 'Seek archive reuses the gate and completes')
    check(state.folder === 42 && state.moves.length === 1 && state.moves[0]?.folderId === 42, 'gate moves to the confirmed 归档 folder')
    check(calls.seekGets === 1, 'archive freshly verifies the source before handing it to the gate')
    check(changedCalls(events).join('|') === 'changed:' + item.sourceId, 'archive notifies the exact source after the gate write')
  }
  {
    const item = seekItem()
    const state: SeekPortState = { mail: mailAt(), folder: null, folders: [], deletes: 0, moves: [], events: [] }
    const { io } = makeIO({ getSeek: async () => mailAt(), portsFor: () => seekPorts(state) })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('archive', [item]), [], options(events, { confirmCreateSeekArchive: async () => false }))
    check(!outcome.consumed && outcome.text.includes('取消'), 'cancelled archive-folder confirmation writes nothing')
    check(state.moves.length === 0 && changedCalls(events).length === 0, 'cancelled archive performs no move and no source refresh')
  }
  {
    const item = seekItem()
    const state: SeekPortState = { mail: mailAt(), folder: null, folders: [], deletes: 0, moves: [], events: [] }
    const { io, calls } = makeIO({ getSeek: async () => mailAt(), portsFor: () => seekPorts(state) })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('delete', [item]), [], options(events))
    check(outcome.consumed && outcome.text.includes('已删除 1 封') && outcome.text.includes('不可恢复'), 'Seek delete is explicit about its permanent risk')
    check(state.deletes === 1 && state.moves.length === 0, 'delete uses only the gate delete port')
    check(calls.seekGets === 1, 'delete freshly verifies the source before the gate write')
    check(changedCalls(events).join('|') === 'changed:' + item.sourceId, 'delete refreshes the source capture')
  }
  {
    const first = seekItem(null, 7, 1), second = seekItem(null, 8, 2)
    const gate = new InboxActionGate()
    const state: SeekPortState = { mail: mailAt(), folder: null, folders: [], deletes: 0, moves: [], events: [] }
    let failed = false
    const ports = seekPorts(state, { deleteSeek: async () => { failed = true; throw new SeekMailError('固定安全错误', 'network') } })
    const { io, calls } = makeIO({ gate, portsFor: () => ports, getSeek: async () => mailAt() })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('delete', [first, second]), [], options(events))
    check(outcome.consumed && outcome.text.includes('未确认') && outcome.text.includes('不要重复'), 'unknown delete stops the batch and warns against retry')
    check(failed && state.deletes === 0 && calls.seekGets === 1, 'gate delete was attempted once; the second item was never reached')
    check(gate.locked(first.key), 'unknown delete leaves the exact gate key locked for verification')
    check(changedCalls(events).join('|') === 'changed:' + first.sourceId, 'unknown write still refreshes the source capture')
  }
  {
    const events: string[] = []
    const { io, calls } = makeIO({ getExternal: async () => ({ ...EXT_MAIL }), portsFor: () => externalPorts(events) })
    const outcome = await new MailChatActionExecutor(io).run(action('archive', [EXT]), [ACCOUNT], options([]))
    check(outcome.consumed && outcome.text.includes('已归档 1 封'), 'external archive still uses the gate special-use move')
    check(events.join('|').includes(`external:${ACCOUNT.id}:${EXT.folderId}:${EXT.messageId}:archive`), 'external archive receives the exact special target')
    check(calls.externalGets === 1, 'external archive freshly verifies the exact message before moving')
  }
  {
    const events: string[] = []
    const { io, calls } = makeIO({ getExternal: async () => ({ ...EXT_MAIL }), portsFor: () => externalPorts(events) })
    const outcome = await new MailChatActionExecutor(io).run(action('delete', [EXT]), [ACCOUNT], options([]))
    check(outcome.consumed && outcome.text.includes('已删除 1 封'), 'external delete completes through the gate')
    check(events.join('|').includes(`external:${ACCOUNT.id}:${EXT.folderId}:${EXT.messageId}:trash`), 'external delete targets the provider trash, never a permanent purge')
    check(calls.externalGets === 1, 'external delete freshly verifies before the special move')
  }
  {
    const item = seekItem(42)
    const state: SeekPortState = { mail: mailAt(42), folder: 42, folders: [{ id: 42, name: '归档' }], deletes: 0, moves: [], events: [] }
    const { io } = makeIO({ getSeek: async () => mailAt(42), portsFor: () => seekPorts(state) })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('archive', [item]), [], options(events))
    check(!outcome.consumed && outcome.text.includes('已在'), 'deterministic already-archived refusal writes nothing')
    check(state.moves.length === 0 && changedCalls(events).length === 0, 'pre-write gate refusal does not refresh sources')
  }

  /* ---------------- stop semantics for flags ---------------- */
  {
    const first = seekItem(null, 7, 1), second = seekItem(null, 8, 2)
    const { io, calls } = makeIO({ getSeek: async () => mailAt(), setSeekRead: async () => { throw new SeekMailError('固定安全错误', 'network') } })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [first, second]), [], options(events))
    check(outcome.consumed && outcome.text.includes('未确认') && outcome.text.includes('不会自动重试'), 'unknown flag write stops and is not retried')
    check(calls.seekGets === 1 && calls.seekReads.length === 1, 'the remaining flag write is never attempted')
    check(changedCalls(events).length === 1, 'unknown flag write refreshes the affected source once')
  }
  {
    const first = seekItem(null, 7, 1), second = seekItem(null, 8, 1)
    const { io, calls } = makeIO({ getSeek: async id => mailAt(null, { id, mailboxId: 1 }), setSeekRead: async () => {} })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [first, second]), [], options(events))
    check(outcome.consumed && outcome.text.includes('回读核对失败'), 'Seek flag read-back mismatch is unknown, not success')
    check(calls.seekReads.length === 1 && calls.seekGets === 2, 'read-back mismatch stops before the remaining source')
    check(changedCalls(events).length === 1, 'read-back mismatch still refreshes the written source')
  }
  {
    const { io, calls } = makeIO({ getExternal: async () => ({ ...EXT_MAIL }), setExternalFlags: async () => ({ ...EXT_MAIL, isRead: true }) })
    const outcome = await new MailChatActionExecutor(io).run(action('markUnread', [EXT]), [ACCOUNT], options([]))
    check(outcome.consumed && outcome.text.includes('回读核对失败'), 'injected external flag read-back must match the requested value')
    check(calls.externalPatches.length === 1, 'external read-back mismatch is never retried')
  }
  {
    const item = seekItem()
    const { io, calls } = makeIO()
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [item]), [], options(events, { current: () => false }))
    check(!outcome.consumed && outcome.text.includes('页面或账户已变化'), 'stale scope refuses before any read or write')
    check(calls.seekGets === 0 && calls.seekReads.length === 0, 'stale scope opens no IO')
  }
  {
    const first = seekItem(null, 7, 1), second = seekItem(null, 8, 2)
    let valid = true, read = false
    const { io, calls } = makeIO({ getSeek: async () => mailAt(null, { isRead: read }), setSeekRead: async () => { read = true; valid = false } })
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [first, second]), [], options([], { current: () => valid }))
    check(outcome.consumed && outcome.text.includes('结果需核对'), 'scope change after a verified write is treated as unconfirmed')
    check(calls.seekGets === 2 && calls.seekReads.length === 1, 'scope change stops the remaining batch after pre-write and read-back reads')
  }
  {
    const item = seekItem()
    const { io, calls } = makeIO()
    const second = seekItem(null, 8, 1)
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [item, second]), [], options([]))
    check(!outcome.consumed && outcome.text.includes('发送前核对未通过'), 'fresh identity mismatch is a definitive pre-write failure')
    check(calls.seekGets === 1 && calls.seekReads.length === 0, 'mismatch stops before the first write and skips the rest')
  }
  {
    const first = seekItem(null, 7, 1), second = seekItem(null, 8, 1)
    const { io, calls } = makeIO({ getSeek: async id => id === 7 ? mailAt(null, { folderId: 8 }) : mailAt(null, { id: 8 }) })
    const outcome = await new MailChatActionExecutor(io).run(action('markRead', [first, second]), [], options([]))
    check(!outcome.consumed && calls.seekGets === 1, 'a moved source is never written through a stale row')
  }

  /* ---------------- Seek move and restore ---------------- */
  {
    const item = seekItem()
    let folder: number | null = null
    let confirmedTarget: Folder | null | undefined
    const { io, calls } = makeIO({
      getSeek: async () => mailAt(folder, { id: 7 }),
      moveSeek: async (_id, folderId) => { folder = folderId },
      listSeekFolders: async () => [{ id: 11, name: '工作' }],
    })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('move', [item]), [], options(events, {
      chooseSeekFolder: async () => 11,
      confirmSeekMove: async (_item, target) => { confirmedTarget = target; return true },
    }))
    check(outcome.consumed && outcome.text.includes('已移动 1 封'), 'Seek move completes after native folder choice and target confirmation')
    check(confirmedTarget?.id === 11 && confirmedTarget?.name === '工作', 'move confirmation receives the exact fresh target folder')
    check(calls.moves.length === 1 && calls.moves[0]?.id === 7 && calls.moves[0]?.folderId === 11, 'move uses the chosen numeric folder id')
    check(calls.folderLists === 1 && calls.seekGets === 3, 'move re-lists, re-reads after confirmation, and reads back after the write')
    check(changedCalls(events).join('|') === 'changed:' + item.sourceId, 'move refreshes the moved source')
  }
  {
    const item = seekItem()
    const { io, calls } = makeIO()
    const outcome = await new MailChatActionExecutor(io).run(action('move', [item]), [], options([], { chooseSeekFolder: async () => undefined }))
    check(!outcome.consumed && outcome.text.includes('取消'), 'dismissed folder choice writes nothing')
    check(calls.folderLists === 0 && calls.seekGets === 0 && calls.moves.length === 0, 'dismissed move performs no confirmation IO')
  }
  {
    const item = seekItem(42)
    let folder: number | null = 42
    const { io, calls } = makeIO({ getSeek: async () => mailAt(folder, { id: 7 }), moveSeek: async () => { folder = null } })
    const outcome = await new MailChatActionExecutor(io).run(action('move', [item]), [], options([], { chooseSeekFolder: async () => null }))
    check(outcome.consumed && outcome.text.includes('已移动 1 封'), 'null from the native chooser means the explicit inbox target')
    check(calls.moves.length === 1 && calls.moves[0]?.folderId === null && calls.folderLists === 0, 'inbox move writes null without a folder list')
  }
  {
    const item = seekItem()
    const { io, calls } = makeIO({ listSeekFolders: async () => [{ id: 11, name: '工作' }] })
    const outcome = await new MailChatActionExecutor(io).run(action('move', [item]), [], options([], { chooseSeekFolder: async () => 12 }))
    check(!outcome.consumed && outcome.text.includes('目标文件夹已变化'), 'missing target folder is rejected after a fresh list')
    check(calls.seekGets === 0 && calls.moves.length === 0, 'missing target never reads or moves the message')
  }
  {
    const item = seekItem(11)
    const { io, calls } = makeIO()
    const outcome = await new MailChatActionExecutor(io).run(action('move', [item]), [], options([], { chooseSeekFolder: async () => 11 }))
    check(!outcome.consumed && outcome.text.includes('没有需要处理'), 'moving to the current folder is a no-op')
    check(calls.folderLists === 0 && calls.moves.length === 0, 'same-folder move never calls list or move')
  }
  {
    const item = seekItem(42)
    const { io, calls } = makeIO({ getSeek: async () => mailAt(42, { id: 7 }) })
    let confirmedTarget: Folder | null | undefined
    const outcome = await new MailChatActionExecutor(io).run(action('move', [item]), [], options([], {
      chooseSeekFolder: async () => null,
      confirmSeekMove: async (_item, target) => { confirmedTarget = target; return false },
    }))
    check(!outcome.consumed && outcome.text.includes('取消'), 'declined target confirmation writes nothing')
    check(confirmedTarget === null && calls.moves.length === 0, 'inbox target reaches confirmation as null and is not moved when declined')
  }
  {
    const item = seekItem()
    let folder: number | null = null, valid = true
    const { io, calls } = makeIO({
      getSeek: async () => { const mail = mailAt(folder, { id: 7 }); if (folder === 11) valid = false; return mail },
      moveSeek: async () => { folder = 11 },
      listSeekFolders: async () => [{ id: 11, name: '工作' }],
    })
    const outcome = await new MailChatActionExecutor(io).run(action('move', [item]), [], options([], { chooseSeekFolder: async () => 11, current: () => valid }))
    check(outcome.consumed && outcome.text.includes('回读') && outcome.text.includes('结果需核对'), 'account change during move read-back is never reported as success')
    check(calls.moves.length === 1 && calls.seekGets === 2, 'move read-back scope change does not retry the write')
  }
  {
    const item = seekItem(42)
    let folder: number | null = 42
    const { io, calls } = makeIO({ getSeek: async () => mailAt(folder, { id: 7 }), moveSeek: async () => { folder = null } })
    const events: string[] = []
    const outcome = await new MailChatActionExecutor(io).run(action('restore', [item]), [], options(events))
    check(outcome.consumed && outcome.text.includes('移回收件箱'), 'Seek restore targets null and completes')
    check(calls.moves.length === 1 && calls.moves[0]?.folderId === null, 'restore writes the explicit null target')
    check(calls.folderLists === 0 && changedCalls(events).length === 1, 'restore needs no folder choice and still refreshes the source')
  }
  {
    const item = seekItem()
    const { io, calls } = makeIO()
    const outcome = await new MailChatActionExecutor(io).run(action('restore', [item]), [], options([]))
    check(!outcome.consumed && outcome.text.includes('无法确认当前位置') && outcome.text.includes('原生文件夹管理'), 'Seek inbox fallback is never claimed as restored')
    check(calls.seekGets === 0 && calls.moves.length === 0, 'ambiguous Seek inbox restore performs no IO')
  }
  {
    const item = seekItem()
    let folder: number | null = null
    const { io, calls } = makeIO({ getSeek: async () => mailAt(folder, { id: 7 }), moveSeek: async () => { folder = 99 }, listSeekFolders: async () => [{ id: 11, name: '工作' }] })
    const outcome = await new MailChatActionExecutor(io).run(action('move', [item]), [], options([], { chooseSeekFolder: async () => 11 }))
    check(outcome.consumed && outcome.text.includes('回读核对失败'), 'move read-back mismatch is reported as unconfirmed')
    check(calls.moves.length === 1 && calls.seekGets === 2, 'read-back mismatch never retries the move')
  }

  Script.exit({ suite: 'mail-chat-action-executor-offline', passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, smtpSends: 0 })
}
main().catch(error => Script.exit({ suite: 'mail-chat-action-executor-offline', passed: checks.length, failed: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 }))
