// Production action/reducer tests. Injected IO only, no live requests or secrets.
import { Script } from 'scripting'
import { InboxActionGate, InboxActionError, inboxActionCapabilities, applyInboxUpdate, InboxActionPorts } from './inbox-actions'
import { seekUnified, externalUnified, unifiedKey } from './aggregate-inbox'
import { SeekMailError, Mail } from './api'
import { ExternalAccount, ExternalMailError } from './external-types'
import { readerDraft, readerDate } from './reader-model'
import { visibleInboxItems, inboxSwipePresentation } from './inbox-presentation'
const checks: string[] = []
function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); checks.push(name) }
async function rejects(fn: () => Promise<unknown>, predicate: (error: unknown) => boolean, name: string) { let error: unknown; try { await fn() } catch (e) { error = e }; check(error !== undefined && predicate(error), name) }
const boxes = [{ id: 1, address: 'one@example.com' }, { id: 2, address: 'two@example.com' }]
const full: Mail = { id: 7, mailboxId: 1, fromAddress: 'sender@example.com', subject: '设计更新', isRead: false, isFlagged: false, bodyText: 'not retained by summary' }
const a = seekUnified(full, boxes), b = seekUnified({ ...full, mailboxId: 2 }, boxes)
const account: ExternalAccount = { id: 'a'.repeat(32), provider: 'imap', name: 'Offline', address: 'offline@example.com', readOnly: false, createdAt: 1, imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 } }
const ext = externalUnified(account, { id: '5:7', folderId: 'imap:SU5CT1g', fromAddress: 'sender@example.com', subject: '邮件', isRead: false, isFlagged: false, hasAttachments: false })
let io = 0, reads = 0, writes = 0, seekMoves = 0, deleted = 0, moves: string[] = []
function ports(overrides: Partial<InboxActionPorts> = {}): InboxActionPorts { return { getSeek: async () => { io++; reads++; return { ...full, folderId: seekMoves ? 11 : undefined } }, readSeek: async () => { io++; writes++ }, listSeekFolders: async () => [{ id: 11, name: '归档' }], createSeekFolder: async () => { throw new Error('unexpected folder create') }, moveSeek: async (id, folderId) => { io++; check(id === full.id && folderId === 11, 'Seek archive uses exact mail and canonical folder IDs'); seekMoves++ }, deleteSeek: async () => { io++; deleted++ }, moveExternal: async (id, folder, message, target) => { io++; check(id === account.id && folder === ext.folderId && message === ext.messageId, 'external move receives exact account/folder/message'); moves.push(target) }, ...overrides } }
async function main() {
  check(inboxActionCapabilities(a, []).completeHint.includes('自定义“归档”文件夹'), 'Seek archive folder meaning is explicit')
  check(inboxActionCapabilities(a, []).completeRemoves, 'Seek archive removes the prior inbox row')
  check(inboxActionCapabilities(ext, [account]).completeRemoves, 'external completion requests actual archive')
  check(inboxActionCapabilities(ext, [account]).completeLabel === '归档邮件', 'external action is named archive, not completion')
  check(inboxActionCapabilities(a, []).completeLabel === '归档邮件', 'Seek action is named archive after adopting the folder strategy')
  const archiveSwipe = inboxSwipePresentation(ext), readSwipe = inboxSwipePresentation(a)
  check(archiveSwipe.title === '归档' && archiveSwipe.systemImage === 'archivebox', 'right swipe shows an archive box and explicit archive title')
  check(readSwipe.title === '归档' && readSwipe.systemImage === 'archivebox', 'Seek archive shares the archive affordance')
  check(archiveSwipe.hint.includes('右滑归档') && archiveSwipe.hint.includes('左滑删除'), 'VoiceOver describes the correct physical directions')
  check(readSwipe.hint.includes('右滑归档至“归档”文件夹') && readSwipe.hint.includes('先确认创建'), 'Seek accessibility describes the folder strategy and first-use confirmation')
  check([archiveSwipe, readSwipe].every(value => value.hint.includes('删除前需要确认')), 'both account types describe deletion confirmation')
  check(inboxActionCapabilities(ext, [{ ...account, readOnly: true }]).canDelete === false, 'read-only hides delete')
  check(inboxActionCapabilities(ext, []).canComplete === false, 'missing account refuses completion')
  check(inboxActionCapabilities({ ...ext, sourceId: 'external:wrong' }, [account]).canDelete === false, 'wrong external source is refused')
  check(inboxActionCapabilities({ ...ext, folderId: 'other' }, [account]).canDelete === false, 'wrong folder identity is refused')
  check(inboxActionCapabilities({ ...a, messageId: '07' }, []).canComplete === false, 'non-canonical numeric Seek identity rejected')
  check(!inboxActionCapabilities({ ...ext, key: 'forged-key' }, [account]).canDelete, 'lock key must match the full composite identity')
  const gate = new InboxActionGate()
  const result = await gate.run(a, 'complete', [], ports())
  check(result.kind === 'removed' && reads === 3 && writes === 0 && seekMoves === 1, 'Seek archive preflights twice, moves once, reads back and never marks read')
  check(!gate.busy(a.key) && !gate.locked(a.key), 'successful completion releases busy and uncertainty')
  const before = seekMoves
  await rejects(() => gate.run(a, 'complete', [], ports()), e => e instanceof InboxActionError && !e.uncertain, 'stale old-folder archive is refused')
  check(seekMoves === before, 'stale archive never repeats the move')
  await gate.run(a, 'delete', [], ports({ getSeek: async () => full }))
  check(deleted === 1, 'confirmed caller delete performs one delete')
  await gate.run(ext, 'complete', [account], ports())
  await gate.run(ext, 'delete', [account], ports())
  check(moves.join(',') === 'archive,trash', 'external complete and delete use distinct safe targets')
  const baseline = io
  await rejects(() => gate.run(ext, 'delete', [{ ...account, readOnly: true }], ports()), e => e instanceof InboxActionError && !e.uncertain, 'read-only fails before IO')
  check(io === baseline, 'read-only refusal opens no connections')
  await rejects(() => gate.run(a, 'delete', [], ports({ getSeek: async () => ({ ...full, mailboxId: 99 }) })), e => e instanceof InboxActionError && !e.uncertain, 'preflight mailbox mismatch fails definitively')
  check(deleted === 1 && !gate.locked(a.key), 'wrong preflight identity neither deletes nor locks')
  await rejects(() => gate.run(a, 'delete', [], ports({ getSeek: async () => ({ ...full, folderId: 8 }) })), e => e instanceof InboxActionError && !e.uncertain, 'preflight moved folder prevents stale inbox delete')
  check(deleted === 1, 'moved mail is not deleted through its stale row')
  const unknownGate = new InboxActionGate()
  let failedWrites = 0
  const unknownPorts = ports({ getSeek: async () => full, deleteSeek: async () => { failedWrites++; throw new SeekMailError('固定安全错误', 'network') } })
  await rejects(() => unknownGate.run(a, 'delete', [], unknownPorts), e => e instanceof InboxActionError && e.uncertain, 'unknown write surfaces uncertainty')
  check(unknownGate.locked(a.key) && !unknownGate.busy(a.key), 'unknown outcome locks exact key but releases busy')
  await rejects(() => unknownGate.run(a, 'delete', [], unknownPorts), e => e instanceof InboxActionError && e.uncertain, 'locked write cannot silently retry')
  check(failedWrites === 1 && !unknownGate.locked(b.key), 'no automatic retry and no cross-mailbox lock')
  unknownGate.acknowledge(a.key)
  check(!unknownGate.locked(a.key), 'explicit verified acknowledgement unlocks')
  const deny = new InboxActionGate()
  await rejects(() => deny.run(ext, 'delete', [account], ports({ moveExternal: async () => { throw new ExternalMailError('permission', '服务器不支持安全移动') } })), e => e instanceof InboxActionError && !e.uncertain, 'unsupported provider move is not claimed successful')
  check(!deny.locked(ext.key), 'definitive unsupported capability needs no unknown lock')
  const readback = new InboxActionGate()
  let readbackCount = 0
  await rejects(() => readback.run(a, 'complete', [], ports({ getSeek: async () => { readbackCount++; if (readbackCount > 2) throw new SeekMailError('回读失败', 'network'); return full }, moveSeek: async () => {} })), e => e instanceof InboxActionError && e.uncertain, 'archive move-success readback-failure never retries the write')
  check(readback.locked(a.key), 'unverified readback keeps write locked')
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const concurrent = new InboxActionGate()
  const flight = concurrent.run(a, 'delete', [], ports({ getSeek: async () => { await barrier; return full } }))
  check(concurrent.busy(a.key), 'gate claims key synchronously before first await')
  await rejects(() => concurrent.run(a, 'complete', [], ports()), e => e instanceof InboxActionError, 'duplicate action is refused while busy')
  release(); await flight
  check(!concurrent.busy(a.key), 'flight completes after explicit release')
  const collision = { ...a, key: unifiedKey(a.sourceId, 'other', a.messageId), folderId: 'other' }
  const list = [a, b, collision]
  const updated = { ...a, isRead: true }
  check(applyInboxUpdate(list, updated, 'all').length === 3, 'all mode keeps read-completed mail')
  check(applyInboxUpdate(list, updated, 'unread').map(item => item.key).join('|') === [b, collision].map(item => item.key).join('|'), 'unread update removes only matching composite key')
  check(applyInboxUpdate(list, { ...updated, key: 'moved', folderId: 'archive' }, 'all', a.key).length === 2, 'folder move removes prior inbox row')
  check(applyInboxUpdate(list, { ...b, isRead: true }, 'all', a.key) === list, 'callback cannot cross an account boundary')
  check(applyInboxUpdate(list, { ...updated, key: 'missing' }, 'all') === list, 'stale callback does not append an absent row')
  check(list[0] === a && !a.isRead, 'reducer never mutates original array or message')
  check(updated.seekMail?.bodyText === undefined, 'aggregate updates retain headers only')
  const draft = readerDraft('reply', { ...full, subject: 'Re: 设计更新' }, '纯文本正文')
  check(draft.to === full.fromAddress && draft.subject === 'Re: 设计更新', 'reply validates sender and avoids duplicate prefix')
  check(readerDraft('reply', { ...full, fromAddress: 'bad\r\nBcc: private@example.com' }, '').to === '', 'header-like malformed sender never becomes recipient')
  const forward = readerDraft('forward', full, '纯文本正文')
  check(forward.to === '' && forward.body.includes('纯文本正文'), 'forward has no inferred recipients and quotes text')
  check(Object.keys(forward).sort().join(',') === 'body,subject,to', 'draft includes no attachments cc bcc or fake thread')
  check(readerDate('bad') === '' && readerDate(undefined) === '', 'invalid and missing dates stay blank')
  const retainedRead = applyInboxUpdate([a], { ...a, isRead: true }, 'unread', a.key, true)
  check(retainedRead.length === 1 && retainedRead[0].isRead, 'live reader retains filtered read header in loaded window')
  check(visibleInboxItems(retainedRead, 'unread', 'all').length === 0, 'retained read header stays hidden from unread UI')
  const unreadAgain = applyInboxUpdate(retainedRead, { ...a, isRead: false }, 'unread', a.key, true)
  check(visibleInboxItems(unreadAgain, 'unread', 'all')[0]?.key === a.key, 'read then unread in same reader restores exact visible row')
  const retainedUnstarred = applyInboxUpdate([{ ...a, isFlagged: true }], { ...a, isFlagged: false }, 'starred', a.key, true)
  check(retainedUnstarred.length === 1 && visibleInboxItems(retainedUnstarred, 'starred', 'all').length === 0, 'live reader unstar hides rather than loses the header')
  const starredAgain = applyInboxUpdate(retainedUnstarred, { ...a, isFlagged: true }, 'starred', a.key, true)
  check(visibleInboxItems(starredAgain, 'starred', 'all')[0]?.key === a.key, 'unstar then star restores the same row without network refresh')
  check(applyInboxUpdate([], a, 'unread', a.key, true).length === 0, 'live reader retention never appends absent or stale identities')
  check(applyInboxUpdate([a], { ...a, key: 'moved', folderId: 'archive' }, 'all', a.key, true).length === 0, 'retention never revives mail moved to another folder')
  check(applyInboxUpdate([a], b, 'all', a.key, true)[0] === a, 'retention does not cross account boundaries')
  Script.exit({ suite: 'inbox-actions-and-reader', passed: checks.length, checks, injectedIOCalls: io, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, smtpSends: 0 })
}
main().catch(error => Script.exit({ suite: 'inbox-actions-and-reader', passed: false, checks, failure: error instanceof Error ? error.message : 'failed' }))
