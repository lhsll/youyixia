// Fully offline QA for the Chinese archive-folder resolver and the archive
// branch of InboxActionGate. Every IO port is injected. This file never mounts
// UI, opens a socket, reads Keychain/Storage, or touches user mail.
import { Script } from 'scripting'
import { SeekArchiveFolderResolver, SeekArchiveFolderError, selectSeekArchiveFolder, SEEK_ARCHIVE_FOLDER_NAME } from './seek-archive-folder'
import { InboxActionGate, InboxActionError, bindSeekActionPorts, inboxActionCapabilities } from './inbox-actions'
import type { InboxActionPorts } from './inbox-actions'
import { seekUnified, externalUnified } from './aggregate-inbox'
import { SeekMailError } from './api'
import type { Folder, Mail, Mailbox } from './api'
import type { ExternalAccount } from './external-types'

const checks: string[] = []
function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); checks.push(name) }
async function rejects(fn: () => Promise<unknown>, predicate: (error: unknown) => boolean, name: string): Promise<unknown> {
  let error: unknown
  let thrown = false
  try { await fn() } catch (caught) { thrown = true; error = caught }
  check(thrown && predicate(error), name)
  return error
}
function isArchive(uncertain?: boolean) { return (error: unknown) => error instanceof SeekArchiveFolderError && (uncertain === undefined || error.uncertain === uncertain) }
function isAction(uncertain?: boolean) { return (error: unknown) => error instanceof InboxActionError && (uncertain === undefined || error.uncertain === uncertain) }
function messageHas(text: string) { return (error: unknown) => error instanceof Error && error.message.includes(text) }

const BOXES: Mailbox[] = [{ id: 1, address: 'one@example.com' }, { id: 2, address: 'two@example.com' }]
const BASE: Mail = { id: 7, mailboxId: 1, folderId: null, fromAddress: 'sender@example.com', fromName: 'Sender', subject: '设计更新', isRead: false, isFlagged: true, status: 'inbox' }
function mailAt(folderId: number | null = null, extra: Partial<Mail> = {}): Mail { return { ...BASE, folderId, ...extra } }
function seekItem(folderId: number | null = null, id = 7, extra: Partial<Mail> = {}) { return seekUnified(mailAt(folderId, { id, ...extra }), BOXES) }
function folderOf(id: number, name: string, extra: Partial<Folder> = {}): Folder { return { id, name, ...extra } }
const ARCHIVE = folderOf(42, '归档')
const ITEM = seekItem()
const ARCHIVED_ITEM = seekItem(42)

type Calls = { get: number; read: number; delete: number; list: number; create: number; move: number; external: number }
type Cell = {
  ports: InboxActionPorts
  calls: Calls
  events: string[]
  getMails: Mail[]
  createNames: string[]
  moves: Array<{ id: number; folderId: number }>
  externalMoves: Array<{ accountId: string; folderId: string; id: string; target: 'archive' | 'trash' }>
}
type PortConfig = {
  folders?: Folder[] | ((call: number) => Folder[] | Promise<Folder[]>)
  list?: (call: number) => Promise<Folder[]>
  create?: (name: string, call: number) => Promise<Folder>
  get?: (id: number, call: number) => Promise<Mail>
  move?: (id: number, folderId: number, call: number) => Promise<void>
  read?: (id: number, value: boolean) => Promise<void>
  delete?: (id: number) => Promise<void>
  externalMove?: (accountId: string, folderId: string, id: string, target: 'archive' | 'trash') => Promise<void>
}
const cells: Cell[] = []
function makePorts(config: PortConfig = {}): Cell {
  const calls: Calls = { get: 0, read: 0, delete: 0, list: 0, create: 0, move: 0, external: 0 }
  const events: string[] = []
  const getMails: Mail[] = []
  const createNames: string[] = []
  const moves: Array<{ id: number; folderId: number }> = []
  const externalMoves: Array<{ accountId: string; folderId: string; id: string; target: 'archive' | 'trash' }> = []
  const ports: InboxActionPorts = {
    getSeek: async id => {
      calls.get++
      events.push(`get:${id}`)
      const mail = config.get ? await config.get(id, calls.get) : mailAt()
      getMails.push(mail)
      return mail
    },
    readSeek: async (id, value) => {
      calls.read++
      events.push(`read:${id}:${value}`)
      if (config.read) await config.read(id, value)
    },
    deleteSeek: async id => {
      calls.delete++
      events.push(`delete:${id}`)
      if (config.delete) await config.delete(id)
    },
    listSeekFolders: async () => {
      calls.list++
      events.push('list')
      if (config.list) return await config.list(calls.list)
      const configured = config.folders
      if (typeof configured === 'function') return await configured(calls.list)
      return configured || []
    },
    createSeekFolder: async name => {
      calls.create++
      createNames.push(name)
      events.push(`create:${name}`)
      if (config.create) return await config.create(name, calls.create)
      return ARCHIVE
    },
    moveSeek: async (id, folderId) => {
      calls.move++
      moves.push({ id, folderId })
      events.push(`move:${id}:${folderId}`)
      if (config.move) await config.move(id, folderId, calls.move)
    },
    moveExternal: async (accountId, folderId, id, target) => {
      calls.external++
      externalMoves.push({ accountId, folderId, id, target })
      events.push(`external:${target}`)
      if (config.externalMove) await config.externalMove(accountId, folderId, id, target)
    },
  }
  const cell: Cell = { ports, calls, events, getMails, createNames, moves, externalMoves }
  cells.push(cell)
  return cell
}

async function main() {
  /* ---------------- unique Chinese archive selection ---------------- */
  check(SEEK_ARCHIVE_FOLDER_NAME === '归档', 'the only archive folder name is the Chinese 归档')
  const work = folderOf(1, '工作')
  check(selectSeekArchiveFolder([]) === null, 'empty directory is not guessed as archived')
  check(selectSeekArchiveFolder([work]) === null, 'unrelated directory does not match')
  const spaced = folderOf(2, ' 归档 ')
  check(selectSeekArchiveFolder([work, spaced]) === spaced, 'trimmed 归档 is the unique match and the same object')
  check(selectSeekArchiveFolder([folderOf(3, 'Archive'), ARCHIVE]) === ARCHIVE, 'English Archive is never inferred')
  check(selectSeekArchiveFolder([folderOf(4, '归档邮件'), folderOf(5, '旧归档')]) === null, 'nearby Chinese names are not inferred')
  const decorated = folderOf(6, '\n归档\t', { icon: 'trash', sortOrder: 99, color: '#000000' })
  check(selectSeekArchiveFolder([work, decorated]) === decorated, 'icon and sort order never decide the target')
  check(selectSeekArchiveFolder([folderOf(7, '工作', { icon: 'archivebox' })]) === null, 'archive icon on another name is ignored')
  check(selectSeekArchiveFolder([folderOf(8, '归档', { icon: 'trash' })])?.id === 8, 'archive icon is not required')

  for (const value of [null, undefined, 'x', 42, {}]) {
    await rejects(async () => selectSeekArchiveFolder(value as any), isArchive(false), 'malformed directory list is rejected: ' + String(value))
  }
  const invalidFolders: Array<[string, any]> = [
    ['null entry', [null]],
    ['missing id', [{ name: '归档' }]],
    ['zero id', [{ id: 0, name: '归档' }]],
    ['negative id', [{ id: -3, name: '归档' }]],
    ['fractional id', [{ id: 1.5, name: '归档' }]],
    ['NaN id', [{ id: NaN, name: '归档' }]],
    ['infinite id', [{ id: Infinity, name: '归档' }]],
    ['string id', [{ id: '42', name: '归档' }]],
    ['empty name', [{ id: 1, name: '' }]],
    ['blank name', [{ id: 1, name: ' \t ' }]],
    ['non-string name', [{ id: 1, name: 7 }]],
    ['duplicate id', [{ id: 1, name: '工作' }, { id: 1, name: '归档' }]],
    ['duplicate 归档 name', [{ id: 1, name: '归档' }, { id: 2, name: ' 归档 ' }]],
  ]
  for (const [label, list] of invalidFolders) {
    await rejects(async () => selectSeekArchiveFolder(list as Folder[]), isArchive(false), 'invalid folder identity rejected: ' + label)
  }
  const identityError = await rejects(async () => selectSeekArchiveFolder([{ id: 1, name: '' } as Folder]), isArchive(false), 'invalid identity reports a safe error')
  check(identityError instanceof SeekArchiveFolderError && identityError.name === 'SeekArchiveFolderError', 'selector errors keep their explicit name')

  /* ---------------- resolver: existing, missing, cancel ---------------- */
  const existing = makePorts({ folders: [ARCHIVE] })
  let existingConfirm = 0
  const resolver = new SeekArchiveFolderResolver()
  const picked = await resolver.resolve(existing.ports, async () => { existingConfirm++; return true }, () => {})
  check(picked?.id === 42, 'resolver selects the unique Chinese folder')
  check(existing.calls.list === 1 && existing.calls.create === 0 && existingConfirm === 0, 'existing folder is neither created nor re-confirmed')

  const missing = makePorts({ folders: [] })
  check(await resolver.resolve(missing.ports, undefined, () => {}) === null, 'missing folder without confirmation returns null')
  check(missing.calls.list === 1 && missing.calls.create === 0 && missing.calls.move === 0, 'missing folder without confirmation writes nothing')

  const cancelled = makePorts({ folders: [] })
  let cancelConfirm = 0
  check(await resolver.resolve(cancelled.ports, async () => { cancelConfirm++; return false }, () => {}) === null, 'declined confirmation returns null')
  check(cancelled.calls.list === 1 && cancelled.calls.create === 0 && cancelConfirm === 1, 'declined confirmation opens no create')

  /* ---------------- resolver: relist after confirmation ---------------- */
  const relisted = makePorts({ folders: call => call === 1 ? [] : [ARCHIVE] })
  let relistConfirm = 0
  const relistedFolder = await resolver.resolve(relisted.ports, async () => { relistConfirm++; return true }, () => {})
  check(relistedFolder?.id === 42 && relistConfirm === 1, 'confirmation is followed by a fresh listing')
  check(relisted.calls.list === 2 && relisted.calls.create === 0, 'another client creation avoids duplicate create')

  /* ---------------- resolver: create once and read back ---------------- */
  const created = makePorts({ folders: call => call >= 3 ? [ARCHIVE] : [] })
  const createdFolder = await resolver.resolve(created.ports, async () => true, () => {})
  check(createdFolder?.id === 42, 'created folder is returned only after verification')
  check(created.calls.create === 1 && created.createNames[0] === '归档', 'create is called exactly once with the Chinese name')
  check(created.calls.list === 3, 'create is followed by exactly one verification listing')

  const trimmed = makePorts({ folders: call => call >= 3 ? [ARCHIVE] : [], create: async () => folderOf(42, ' 归档 ') })
  const trimmedFolder = await resolver.resolve(trimmed.ports, async () => true, () => {})
  check(trimmedFolder?.id === 42 && trimmed.calls.create === 1, 'created name is validated after trimming')

  const bcExisting = makePorts({ folders: [ARCHIVE] })
  let bcExistingCalls = 0
  check((await new SeekArchiveFolderResolver().resolve(bcExisting.ports, async () => true, () => {}, async () => { bcExistingCalls++ }))?.id === 42 && bcExistingCalls === 0, 'beforeCreate is skipped when the folder already exists')
  const bcCancel = makePorts({ folders: [] })
  let bcCancelCalls = 0
  check(await new SeekArchiveFolderResolver().resolve(bcCancel.ports, async () => false, () => {}, async () => { bcCancelCalls++ }) === null && bcCancelCalls === 0, 'beforeCreate is skipped when confirmation is declined')
  const bcRelist = makePorts({ folders: call => call === 1 ? [] : [ARCHIVE] })
  let bcRelistCalls = 0
  check((await new SeekArchiveFolderResolver().resolve(bcRelist.ports, async () => true, () => {}, async () => { bcRelistCalls++ }))?.id === 42 && bcRelistCalls === 0, 'beforeCreate is skipped when another client created the folder')
  const bcFailure = makePorts({ folders: [] })
  let bcFailureCalls = 0
  const bcFailureResolver = new SeekArchiveFolderResolver()
  await rejects(() => bcFailureResolver.resolve(bcFailure.ports, async () => true, () => {}, async () => { bcFailureCalls++; throw new Error('stale source') }), e => e instanceof Error && e.message === 'stale source', 'beforeCreate stale source aborts the create')
  check(bcFailureCalls === 1 && bcFailure.calls.create === 0 && bcFailure.calls.list === 2, 'beforeCreate failure performs no folder POST')
  check(await bcFailureResolver.resolve(bcFailure.ports, async () => false, () => {}) === null && bcFailure.calls.create === 0, 'beforeCreate failure leaves no create uncertainty')

  /* ---------------- resolver: bad create response ---------------- */
  const badCreates: Array<[string, any]> = [
    ['null response', null],
    ['zero id', folderOf(0, '归档')],
    ['string id', { id: '42', name: '归档' }],
    ['wrong name', folderOf(42, 'Archive')],
    ['missing name', { id: 42 }],
  ]
  for (const [label, response] of badCreates) {
    const cell = makePorts({ folders: [], create: async () => response as Folder })
    const error = await rejects(() => new SeekArchiveFolderResolver().resolve(cell.ports, async () => true, () => {}), isArchive(true), 'invalid create response is uncertain: ' + label)
    check(cell.calls.create === 1 && cell.calls.list === 2 && messageHas('无法核对唯一目标')(error), 'invalid create response is neither verified nor repeated: ' + label)
  }

  /* ---------------- resolver: verification failures ---------------- */
  const verificationFailures: Array<[string, PortConfig]> = [
    ['missing on verification', { folders: [] }],
    ['different id', { folders: call => call >= 3 ? [folderOf(43, '归档')] : [] }],
    ['verification throws', { folders: [], list: async call => { if (call >= 3) throw new SeekMailError('网络中断', 'network'); return [] } }],
    ['duplicate names', { folders: call => call >= 3 ? [folderOf(42, '归档'), folderOf(43, '归档')] : [] }],
  ]
  for (const [label, config] of verificationFailures) {
    const cell = makePorts(config)
    const error = await rejects(() => new SeekArchiveFolderResolver().resolve(cell.ports, async () => true, () => {}), isArchive(true), 'created folder cannot be verified: ' + label)
    check(cell.calls.create === 1 && cell.calls.list === 3 && messageHas('无法核对唯一目标')(error), 'verification failure is uncertain and never replayed: ' + label)
  }
  const mismatchedId = makePorts({ folders: call => call >= 3 ? [ARCHIVE] : [], create: async () => folderOf(99, '归档') })
  const mismatchedError = await rejects(() => new SeekArchiveFolderResolver().resolve(mismatchedId.ports, async () => true, () => {}), isArchive(true), 'created id must match the unique fresh listing')
  check(mismatchedId.calls.create === 1 && mismatchedId.calls.list === 3 && messageHas('无法核对唯一目标')(mismatchedError), 'id mismatch is uncertain and not retried')

  /* ---------------- resolver: ambiguous create and explicit ack ---------------- */
  const ambiguous = makePorts({ folders: [], create: async () => { throw new SeekMailError('网络中断', 'network') } })
  let ambiguousConfirm = 0
  const ambiguousResolver = new SeekArchiveFolderResolver()
  const ambiguousError = await rejects(() => ambiguousResolver.resolve(ambiguous.ports, async () => { ambiguousConfirm++; return true }, () => {}), isArchive(true), 'network create failure is uncertain')
  check(ambiguous.calls.create === 1 && ambiguous.calls.list === 2 && ambiguousConfirm === 1, 'ambiguous create is attempted once after the relist')
  check(messageHas('尚未移动')(ambiguousError), 'ambiguous create tells the reader nothing was moved')
  const replayError = await rejects(() => ambiguousResolver.resolve(ambiguous.ports, async () => { ambiguousConfirm++; return true }, () => {}), isArchive(false), 'unresolved create cannot be silently replayed')
  check(ambiguous.calls.create === 1 && ambiguous.calls.list === 3 && ambiguousConfirm === 1, 'uncertain create is not replayed and confirmation is not asked again')
  check(messageHas('上次创建')(replayError), 'replay refusal explains the pending verification')
  ambiguousResolver.acknowledge()
  check(await ambiguousResolver.resolve(ambiguous.ports, async () => { ambiguousConfirm++; return false }, () => {}) === null, 'explicit acknowledgement clears create uncertainty')
  check(ambiguous.calls.create === 1 && ambiguousConfirm === 2 && ambiguous.calls.list === 4, 'acknowledgement itself creates nothing')

  const generic = makePorts({ folders: [], create: async () => { throw new Error('boom') } })
  await rejects(() => new SeekArchiveFolderResolver().resolve(generic.ports, async () => true, () => {}), isArchive(true), 'unclassified create failure is uncertain')

  let definiteFolders: Folder[] = []
  const definite = makePorts({ folders: () => definiteFolders, create: async () => { throw new SeekMailError('名称被拒绝', 'validation') } })
  let definiteConfirm = 0
  const definiteResolver = new SeekArchiveFolderResolver()
  await rejects(() => definiteResolver.resolve(definite.ports, async () => { definiteConfirm++; return true }, () => {}), e => e instanceof SeekMailError && e.code === 'validation', 'definitive create failure stays definitive')
  check(await definiteResolver.resolve(definite.ports, async () => false, () => {}) === null, 'definitive failure is not treated as an uncertain create')
  definiteFolders = [ARCHIVE]
  const definiteRetry = await definiteResolver.resolve(definite.ports, async () => { throw new Error('must not confirm') }, () => {})
  check(definiteRetry?.id === 42 && definite.calls.create === 1, 'definitive failure can retry and sees the folder without creating')

  let clearsFolders: Folder[] = []
  let clearsCreate = 0
  const clears = makePorts({ folders: () => clearsFolders, create: async () => { clearsCreate++; throw new SeekMailError('网络中断', 'network') } })
  const clearsResolver = new SeekArchiveFolderResolver()
  await rejects(() => clearsResolver.resolve(clears.ports, async () => true, () => {}), isArchive(true), 'uncertain create starts locked')
  clearsFolders = [ARCHIVE]
  const recovered = await clearsResolver.resolve(clears.ports, async () => { throw new Error('must not confirm') }, () => {})
  check(recovered?.id === 42 && clearsCreate === 1, 'a unique fresh listing resolves uncertainty without another create')
  clearsFolders = []
  check(await clearsResolver.resolve(clears.ports, async () => false, () => {}) === null, 'resolved uncertainty no longer blocks a new confirmation')

  /* ---------------- resolver: current guard and reentry ---------------- */
  const guarded = makePorts({ folders: [ARCHIVE] })
  let guardCalls = 0
  await rejects(() => new SeekArchiveFolderResolver().resolve(guarded.ports, undefined, () => { guardCalls++; throw new Error('current') }), e => e instanceof Error && e.message === 'current', 'assertCurrent before listing aborts')
  check(guarded.calls.list === 0 && guarded.calls.create === 0, 'aborted current check opens no directory write')
  const guardedAfter = makePorts({ folders: [ARCHIVE] })
  let guardAfterCalls = 0
  const guardedAfterResolver = new SeekArchiveFolderResolver()
  await rejects(() => guardedAfterResolver.resolve(guardedAfter.ports, undefined, () => { if (++guardAfterCalls === 2) throw new Error('stale') }), e => e instanceof Error && e.message === 'stale', 'assertCurrent after listing aborts stale selection')
  check(guardedAfter.calls.list === 1 && guardedAfter.calls.create === 0, 'stale post-list check does not create')
  check((await guardedAfterResolver.resolve(guardedAfter.ports, undefined, () => {}))?.id === 42, 'aborted resolution releases its reentry guard')

  let releaseResolverList: () => void = () => {}
  const resolverBarrier = new Promise<void>(resolve => { releaseResolverList = resolve })
  const concurrent = makePorts({ list: async call => { if (call === 1) await resolverBarrier; return [ARCHIVE] } })
  const concurrentResolver = new SeekArchiveFolderResolver()
  const resolverFlight = concurrentResolver.resolve(concurrent.ports, undefined, () => {})
  await rejects(() => concurrentResolver.resolve(concurrent.ports, undefined, () => {}), e => isArchive(false)(e) && messageHas('正在准备')(e), 'resolver refuses concurrent reentry')
  check(concurrent.calls.list === 1 && concurrent.calls.create === 0, 'reentry refusal performs no extra listing')
  releaseResolverList()
  check((await resolverFlight)?.id === 42, 'first resolver flight completes')
  check((await concurrentResolver.resolve(concurrent.ports, undefined, () => {}))?.id === 42, 'resolver accepts the next attempt after completion')

  let releaseAckList: () => void = () => {}
  const ackListBarrier = new Promise<void>(resolve => { releaseAckList = resolve })
  let ackListEntered: () => void = () => {}
  const ackListReady = new Promise<void>(resolve => { ackListEntered = resolve })
  let ackCreate = 0
  const ackCell = makePorts({
    list: async call => { if (call === 3) { ackListEntered(); await ackListBarrier } return [] },
    create: async () => { ackCreate++; throw new SeekMailError('网络中断', 'network') },
  })
  const ackResolver = new SeekArchiveFolderResolver()
  await rejects(() => ackResolver.resolve(ackCell.ports, async () => true, () => {}), isArchive(true), 'busy-ack setup leaves create uncertainty')
  const ackHeldFlight = ackResolver.resolve(ackCell.ports, async () => { throw new Error('must not confirm') }, () => {})
  await ackListReady
  check(ackResolver.acknowledge() === false, 'resolver acknowledgement is refused while a listing is in flight')
  releaseAckList()
  await rejects(() => ackHeldFlight, e => isArchive(false)(e) && messageHas('上次创建')(e), 'busy acknowledgement preserves create uncertainty')
  check(ackResolver.acknowledge() === true, 'idle resolver acknowledgement succeeds')
  check(await ackResolver.resolve(ackCell.ports, async () => false, () => {}) === null && ackCreate === 1, 'successful acknowledgement allows a fresh confirmation without another create')

  /* ---------------- gate: capability and identity guards ---------------- */
  const capability = inboxActionCapabilities(ITEM, [])
  check(capability.completeLabel === '归档邮件' && capability.completeRemoves && capability.canComplete, 'Seek complete is explicitly archive and removes the row')
  check(capability.completeHint.includes('不改变已读或星标状态'), 'archive hint promises no read or star change')
  check(capability.completeHint.includes('不是服务端 archived 状态'), 'archive hint never claims a server archived state')
  check(!capability.completeHint.includes('标为已读'), 'archive hint is not the old read action')
  check(!('starSeek' in ITEM) && !('flagSeek' in ITEM), 'the item carries no star/flag writer port')

  const identityCell = makePorts()
  const identityGate = new InboxActionGate()
  const forgedItems = [
    ['non-canonical id', { ...ITEM, messageId: '07' }],
    ['wrong source', { ...ITEM, sourceId: 'seek:2' }],
    ['wrong mailbox', { ...ITEM, mailboxId: 2 }],
    ['nested mail id', { ...ITEM, seekMail: ITEM.seekMail ? { ...ITEM.seekMail, id: 8 } : undefined }],
    ['forged key', { ...ITEM, key: 'forged-key' }],
  ]
  for (const [label, forged] of forgedItems) {
    await rejects(() => identityGate.run(forged as any, 'complete', [], identityCell.ports), isAction(false), 'invalid seek identity is refused: ' + label)
  }
  check(identityCell.calls.get === 0 && identityCell.calls.list === 0 && identityCell.calls.move === 0 && identityCell.calls.read === 0, 'invalid identities open no ports')
  check(!identityGate.busy(ITEM.key) && !identityGate.locked(ITEM.key), 'refused identities leave the gate clear')

  /* ---------------- gate: existing folder success ---------------- */
  const good = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 3 ? mailAt(42) : mailAt(), read: async () => { throw new Error('archive must not set read') } })
  const gate = new InboxActionGate()
  const result = await gate.run(ITEM, 'complete', [], good.ports)
  check(result.kind === 'removed', 'successful archive removes the inbox row')
  check(good.calls.get === 3 && good.calls.list === 2 && good.calls.move === 1 && good.calls.create === 0, 'existing archive uses two preflight reads, two target reads and one move')
  check(good.calls.read === 0 && good.calls.delete === 0 && good.calls.external === 0, 'archive never touches read, delete or external ports')
  check(good.moves.length === 1 && good.moves[0]?.id === 7 && good.moves[0]?.folderId === 42, 'move uses the exact message and Chinese folder id')
  check(good.getMails.every(mail => mail.isRead === false && mail.isFlagged === true), 'archive reads never change read or star state')
  check(!gate.busy(ITEM.key) && !gate.locked(ITEM.key), 'successful archive releases busy and lock')

  /* ---------------- gate: missing, cancel, no confirm ---------------- */
  const cancelledCell = makePorts({ folders: [] })
  let cancelGateConfirm = 0
  const cancelledGate = new InboxActionGate()
  const cancelledResult = await cancelledGate.run(ITEM, 'complete', [], cancelledCell.ports, {
    confirmCreateSeekArchive: async () => { cancelGateConfirm++; return false },
    onPrepared: () => { throw new Error('prepared must not run') },
  })
  check(cancelledResult.kind === 'cancelled' && cancelledCell.calls.move === 0 && cancelledCell.calls.create === 0, 'cancelled confirmation moves nothing')
  check(cancelledCell.calls.get === 1 && cancelledCell.calls.list === 1 && cancelGateConfirm === 1, 'cancelled confirmation only preflights once')
  check(!cancelledGate.locked(ITEM.key) && !cancelledGate.busy(ITEM.key), 'cancelled confirmation leaves no lock')
  const noConfirmCell = makePorts({ folders: [] })
  const noConfirmResult = await new InboxActionGate().run(ITEM, 'complete', [], noConfirmCell.ports)
  check(noConfirmCell.calls.create === 0 && noConfirmCell.calls.move === 0 && noConfirmCell.calls.list === 1, 'no confirmation callback performs no create')
  check(noConfirmResult.kind === 'cancelled', 'no confirmation callback returns cancelled')

  /* ---------------- gate: relist catches another client ---------------- */
  const relistCell = makePorts({ folders: call => call === 1 ? [] : [ARCHIVE], get: async (_id, call) => call === 3 ? mailAt(42) : mailAt() })
  let relistGateConfirm = 0
  const relistResult = await new InboxActionGate().run(ITEM, 'complete', [], relistCell.ports, { confirmCreateSeekArchive: async () => { relistGateConfirm++; return true } })
  check(relistResult.kind === 'removed' && relistCell.calls.create === 0, 'fresh listing after confirmation prevents duplicate create')
  check(relistCell.calls.get === 3 && relistCell.calls.list === 3 && relistCell.calls.move === 1 && relistGateConfirm === 1, 'another client folder is used directly')

  /* ---------------- gate: create order and onPrepared ---------------- */
  const orderCell = makePorts({ folders: call => call === 3 || call === 4 ? [ARCHIVE] : [], get: async (_id, call) => call === 4 ? mailAt(42) : mailAt() })
  const orderGate = new InboxActionGate()
  const orderEvents = orderCell.events
  const orderResult = await orderGate.run(ITEM, 'complete', [], orderCell.ports, {
    confirmCreateSeekArchive: async () => { orderEvents.push('confirm'); return true },
    onPrepared: () => { orderEvents.push('prepared') },
  })
  check(orderEvents.join('|') === 'get:7|list|confirm|list|get:7|create:归档|list|get:7|list|prepared|move:7:42|get:7', 'archive port order is confirm, relist, source revalidation, create, verify, fresh source, target, prepare, move, readback')
  check(orderResult.kind === 'removed' && orderCell.calls.create === 1 && orderCell.createNames[0] === '归档', 'created archive performs one named create')
  check(orderCell.calls.list === 4 && orderCell.calls.get === 4 && orderCell.calls.move === 1 && orderCell.calls.read === 0, 'created archive reads the source four times and the target four times')
  check(orderEvents.indexOf('prepared') > orderEvents.indexOf('create:归档') && orderEvents.indexOf('prepared') < orderEvents.indexOf('move:7:42'), 'onPrepared runs only after target preflight and before move')

  const preparedFailure = makePorts({ folders: [ARCHIVE] })
  const preparedFailureGate = new InboxActionGate()
  await rejects(() => preparedFailureGate.run(ITEM, 'complete', [], preparedFailure.ports, { onPrepared: () => { throw new Error('ui failed') } }), isAction(false), 'onPrepared failure aborts before move')
  check(preparedFailure.calls.move === 0 && preparedFailure.calls.read === 0 && !preparedFailureGate.locked(ITEM.key), 'onPrepared failure leaves no write or lock')

  /* ---------------- gate: already target is never moved ---------------- */
  const alreadyCell = makePorts({ folders: [ARCHIVE], get: async () => mailAt(42), move: async () => { throw new Error('must not move') } })
  const alreadyGate = new InboxActionGate()
  let alreadyPrepared = 0
  await rejects(() => alreadyGate.run(ARCHIVED_ITEM, 'complete', [], alreadyCell.ports, { confirmCreateSeekArchive: async () => { throw new Error('must not confirm') }, onPrepared: () => { alreadyPrepared++ } }), e => isAction(false)(e) && messageHas('已在“归档”文件夹')(e), 'mail already in the target is refused')
  check(alreadyCell.calls.get === 1 && alreadyCell.calls.list === 1 && alreadyCell.calls.move === 0 && alreadyCell.calls.create === 0 && alreadyPrepared === 0, 'already archived mail is not moved or prepared twice')
  check(!alreadyGate.locked(ARCHIVED_ITEM.key), 'already archived refusal is definitive and unlocked')

  /* ---------------- gate: no state=archived guessing ---------------- */
  const statusItem = seekItem(null, 7, { status: 'archived' })
  const statusCell = makePorts({ folders: [folderOf(9, 'Archive', { icon: 'archivebox' })] })
  const statusResult = await new InboxActionGate().run(statusItem, 'complete', [], statusCell.ports)
  check(statusResult.kind === 'cancelled' && statusCell.calls.create === 0 && statusCell.calls.move === 0, 'server archived status never substitutes for the Chinese folder')
  const statusTarget = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 3 ? mailAt(42, { status: 'archived' }) : mailAt(null, { status: 'archived' }) })
  const statusTargetResult = await new InboxActionGate().run(statusItem, 'complete', [], statusTarget.ports)
  check(statusTargetResult.kind === 'removed' && statusTarget.moves[0]?.folderId === 42, 'an explicit Chinese target still performs a real move')
  check(statusTarget.calls.read === 0 && statusTarget.getMails.every(mail => mail.isRead === false && mail.isFlagged === true), 'status guessing never touches read or star state')

  /* ---------------- gate: source and target preflight changes ---------------- */
  const sourceStartGate = new InboxActionGate()
  const wrongStart = makePorts({ get: async () => mailAt(99) })
  await rejects(() => sourceStartGate.run(ITEM, 'complete', [], wrongStart.ports), e => isAction(false)(e) && messageHas('服务器邮件与当前邮箱或文件夹不匹配')(e), 'initial source mismatch aborts before directory work')
  check(wrongStart.calls.get === 1 && wrongStart.calls.list === 0 && wrongStart.calls.move === 0 && !sourceStartGate.locked(ITEM.key), 'source mismatch performs no target write')

  const movedAway = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 2 ? mailAt(99) : mailAt() })
  await rejects(() => sourceStartGate.run(ITEM, 'complete', [], movedAway.ports), e => isAction(false)(e) && messageHas('邮件已离开原邮箱或文件夹')(e), 'fresh source folder change aborts the archive')
  check(movedAway.calls.get === 2 && movedAway.calls.list === 1 && movedAway.calls.move === 0, 'fresh source change moves nothing')

  const mailboxChanged = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 2 ? { ...mailAt(), mailboxId: 2 } : mailAt() })
  await rejects(() => sourceStartGate.run(ITEM, 'complete', [], mailboxChanged.ports), e => isAction(false)(e) && messageHas('邮件已离开原邮箱或文件夹')(e), 'fresh source mailbox change aborts the archive')
  check(mailboxChanged.calls.move === 0 && mailboxChanged.calls.list === 1, 'fresh mailbox change moves nothing')

  const idChanged = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 2 ? mailAt(null, { id: 8 }) : mailAt() })
  await rejects(() => sourceStartGate.run(ITEM, 'complete', [], idChanged.ports), e => isAction(false)(e) && messageHas('邮件已离开原邮箱或文件夹')(e), 'fresh source id change aborts the archive')
  check(idChanged.calls.move === 0, 'fresh id change moves nothing')

  const targetGate = new InboxActionGate()
  const changedTarget = makePorts({ folders: call => call === 2 ? [folderOf(43, '归档')] : [ARCHIVE] })
  await rejects(() => targetGate.run(ITEM, 'complete', [], changedTarget.ports), e => isAction(false)(e) && messageHas('“归档”文件夹已变化')(e), 'target id change aborts before move')
  check(changedTarget.calls.get === 2 && changedTarget.calls.list === 2 && changedTarget.calls.move === 0 && !targetGate.locked(ITEM.key), 'target id change is definitive and moves nothing')

  const targetGone = makePorts({ folders: call => call === 2 ? [] : [ARCHIVE] })
  await rejects(() => targetGate.run(ITEM, 'complete', [], targetGone.ports), e => isAction(false)(e) && messageHas('“归档”文件夹已变化')(e), 'target disappearance aborts before move')
  check(targetGone.calls.move === 0 && !targetGate.locked(ITEM.key), 'target disappearance moves nothing')

  const targetDuplicate = makePorts({ folders: call => call === 2 ? [ARCHIVE, folderOf(43, '归档')] : [ARCHIVE] })
  await rejects(() => targetGate.run(ITEM, 'complete', [], targetDuplicate.ports), e => isAction(false)(e) && messageHas('多个同名')(e), 'target duplication at preflight is ambiguous')
  check(targetDuplicate.calls.move === 0 && !targetGate.locked(ITEM.key), 'target duplication never moves')

  const beforeCreateCell = makePorts({ folders: [], get: async (_id, call) => call === 2 ? mailAt(99) : mailAt() })
  const beforeCreateGate = new InboxActionGate()
  await rejects(() => beforeCreateGate.run(ITEM, 'complete', [], beforeCreateCell.ports, { confirmCreateSeekArchive: async () => true, onPrepared: () => { throw new Error('must not prepare') } }), e => isAction(false)(e) && messageHas('邮件已离开原位置')(e), 'source change during confirmation aborts before folder creation')
  check(beforeCreateCell.calls.get === 2 && beforeCreateCell.calls.list === 2 && beforeCreateCell.calls.create === 0 && beforeCreateCell.calls.move === 0, 'beforeCreate stale source performs no folder POST and no move')
  check(!beforeCreateGate.locked(ITEM.key), 'beforeCreate source change is definitive and unlocked')

  const beforeCreateReadCell = makePorts({ folders: [], get: async (_id, call) => { if (call === 2) throw new SeekMailError('网络中断', 'network'); return mailAt() } })
  const beforeCreateReadGate = new InboxActionGate()
  await rejects(() => beforeCreateReadGate.run(ITEM, 'complete', [], beforeCreateReadCell.ports, { confirmCreateSeekArchive: async () => true }), isAction(false), 'source read failure during confirmation aborts before creation')
  check(beforeCreateReadCell.calls.create === 0 && beforeCreateReadCell.calls.move === 0 && beforeCreateReadCell.calls.list === 2 && !beforeCreateReadGate.locked(ITEM.key), 'failed beforeCreate read performs no write')

  let currentBeforeCreate = true
  const beforeCreateCurrentCell = makePorts({ folders: [], get: async (_id, call) => { if (call === 2) currentBeforeCreate = false; return mailAt() } })
  const beforeCreateCurrentGate = new InboxActionGate()
  await rejects(() => beforeCreateCurrentGate.run(ITEM, 'complete', [], beforeCreateCurrentCell.ports, { confirmCreateSeekArchive: async () => true, isCurrent: () => currentBeforeCreate }), e => isAction(false)(e) && messageHas('页面或账户已变化')(e), 'page change during source revalidation aborts before creation')
  check(beforeCreateCurrentCell.calls.create === 0 && beforeCreateCurrentCell.calls.move === 0 && !beforeCreateCurrentGate.locked(ITEM.key), 'beforeCreate page change performs no write')

  const createChanged = makePorts({ folders: call => call <= 2 ? [] : call === 3 ? [ARCHIVE] : [folderOf(43, '归档')] })
  const createChangedGate = new InboxActionGate()
  await rejects(() => createChangedGate.run(ITEM, 'complete', [], createChanged.ports, { confirmCreateSeekArchive: async () => true, onPrepared: () => { throw new Error('must not prepare') } }), e => isAction(false)(e) && messageHas('“归档”文件夹已变化')(e), 'created target must still match immediately before move')
  check(createChanged.calls.create === 1 && createChanged.calls.move === 0 && !createChangedGate.locked(ITEM.key), 'created-target change moves nothing and needs no lock')

  /* ---------------- gate: page/current changes ---------------- */
  const staleStart = makePorts()
  await rejects(() => new InboxActionGate().run(ITEM, 'complete', [], staleStart.ports, { isCurrent: () => false }), e => isAction(false)(e) && messageHas('页面或账户已变化')(e), 'stale page aborts before ports')
  check(staleStart.calls.get === 0 && staleStart.calls.list === 0, 'stale page opens no ports')

  let currentDuringGet = true
  const initialGetCell = makePorts({ folders: [ARCHIVE], get: async () => { currentDuringGet = false; return mailAt() } })
  const initialGetGate = new InboxActionGate()
  await rejects(() => initialGetGate.run(ITEM, 'complete', [], initialGetCell.ports, { isCurrent: () => currentDuringGet }), e => isAction(false)(e) && messageHas('页面或账户已变化')(e), 'initial source read rechecks the current page')
  check(initialGetCell.calls.get === 1 && initialGetCell.calls.list === 0 && initialGetCell.calls.move === 0 && !initialGetGate.locked(ITEM.key), 'stale initial source read performs no directory work')

  let currentAtConfirm = true
  const confirmChanged = makePorts({ folders: [] })
  await rejects(() => new InboxActionGate().run(ITEM, 'complete', [], confirmChanged.ports, { confirmCreateSeekArchive: async () => { currentAtConfirm = false; return true }, isCurrent: () => currentAtConfirm }), e => isAction(false)(e) && messageHas('页面或账户已变化')(e), 'page change during confirmation aborts before create')
  check(confirmChanged.calls.get === 1 && confirmChanged.calls.list === 1 && confirmChanged.calls.create === 0 && confirmChanged.calls.move === 0, 'confirmation page change writes nothing')

  let currentAtPrepared = true
  const preparedChanged = makePorts({ folders: [ARCHIVE] })
  const preparedChangedGate = new InboxActionGate()
  await rejects(() => preparedChangedGate.run(ITEM, 'complete', [], preparedChanged.ports, { onPrepared: () => { currentAtPrepared = false }, isCurrent: () => currentAtPrepared }), e => isAction(false)(e) && messageHas('页面或账户已变化')(e), 'page change after onPrepared prevents the move')
  check(preparedChanged.calls.move === 0 && preparedChanged.calls.read === 0 && !preparedChangedGate.locked(ITEM.key), 'post-prepare page change leaves no write or lock')

  /* ---------------- gate: unknown move locks, explicit ack unlocks ---------------- */
  const unknownGate = new InboxActionGate()
  const unknownCell = makePorts({ folders: [ARCHIVE], move: async () => { throw new SeekMailError('网络中断', 'network') } })
  let unknownPrepared = 0
  await rejects(() => unknownGate.run(ITEM, 'complete', [], unknownCell.ports, { onPrepared: () => { unknownPrepared++ } }), isAction(true), 'unknown move outcome locks the exact item')
  check(unknownCell.calls.get === 2 && unknownCell.calls.list === 2 && unknownCell.calls.move === 1 && unknownCell.calls.read === 0 && unknownPrepared === 1, 'unknown move is attempted once after preparation')
  check(unknownGate.locked(ITEM.key) && !unknownGate.busy(ITEM.key), 'unknown move releases busy but keeps the lock')
  const unknownMoveCount = unknownCell.calls.move
  await rejects(() => unknownGate.run(ITEM, 'complete', [], unknownCell.ports), isAction(true), 'locked item cannot retry automatically')
  check(unknownCell.calls.move === unknownMoveCount && unknownCell.calls.get === 2, 'locked retry performs no IO')
  unknownGate.acknowledge(ITEM.key)
  check(!unknownGate.locked(ITEM.key), 'explicit acknowledgement unlocks after human verification')
  const retryCell = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 3 ? mailAt(42) : mailAt() })
  check((await unknownGate.run(ITEM, 'complete', [], retryCell.ports)).kind === 'removed' && retryCell.calls.move === 1, 'acknowledged item can be archived deliberately')

  /* ---------------- gate: move succeeded but readback failed ---------------- */
  const readbackGate = new InboxActionGate()
  const readbackCell = makePorts({ folders: [ARCHIVE], get: async (_id, call) => { if (call === 3) throw new SeekMailError('回读中断', 'network'); return mailAt() } })
  await rejects(() => readbackGate.run(ITEM, 'complete', [], readbackCell.ports), e => isAction(true)(e) && messageHas('无法回读核对')(e), 'successful move with failed readback is uncertain')
  check(readbackCell.calls.move === 1 && readbackCell.calls.get === 3 && readbackCell.calls.read === 0, 'readback failure follows exactly one move')
  check(readbackGate.locked(ITEM.key), 'unverified readback keeps the write locked')
  const readbackMoves = readbackCell.calls.move
  await rejects(() => readbackGate.run(ITEM, 'complete', [], readbackCell.ports), isAction(true), 'readback failure never retries the move')
  check(readbackCell.calls.move === readbackMoves && readbackCell.calls.get === 3, 'locked readback item performs no new IO')

  const wrongReadGate = new InboxActionGate()
  const wrongReadCell = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 3 ? mailAt(43) : mailAt() })
  await rejects(() => wrongReadGate.run(ITEM, 'complete', [], wrongReadCell.ports), e => isAction(true)(e) && messageHas('归档位置不一致')(e), 'readback to another folder is uncertain')
  check(wrongReadCell.calls.move === 1 && wrongReadGate.locked(ITEM.key), 'wrong readback folder locks without retry')

  /* ---------------- gate: delete stays independent ---------------- */
  const deleteGate = new InboxActionGate()
  const deleteCell = makePorts({ folders: [], list: async () => { throw new Error('delete must not list') }, create: async () => { throw new Error('delete must not create') }, move: async () => { throw new Error('delete must not move') } })
  const deleteResult = await deleteGate.run(ITEM, 'delete', [], deleteCell.ports)
  check(deleteResult.kind === 'removed' && deleteCell.calls.delete === 1 && deleteCell.calls.get === 1, 'delete keeps its single source read and delete')
  check(deleteCell.calls.list === 0 && deleteCell.calls.create === 0 && deleteCell.calls.move === 0 && deleteCell.calls.read === 0, 'delete never resolves the archive folder')
  check(!deleteGate.locked(ITEM.key), 'successful delete leaves no lock')

  /* ---------------- gate: same-key concurrency and reentry ---------------- */
  let releaseGet: () => void = () => {}
  const getBarrier = new Promise<void>(resolve => { releaseGet = resolve })
  const flightCell = makePorts({ folders: [ARCHIVE], get: async (_id, call) => { if (call === 1) await getBarrier; return call === 3 ? mailAt(42) : mailAt() } })
  const flightGate = new InboxActionGate()
  const flight = flightGate.run(ITEM, 'complete', [], flightCell.ports)
  check(flightGate.busy(ITEM.key), 'gate claims the key before its first await')
  const duplicateCell = makePorts()
  await rejects(() => flightGate.run(ITEM, 'complete', [], duplicateCell.ports), e => isAction(false)(e) && messageHas('正在处理中')(e), 'same gate refuses concurrent duplicate action')
  check(duplicateCell.calls.get === 0 && duplicateCell.calls.list === 0, 'refused duplicate opens no ports')
  releaseGet()
  check((await flight).kind === 'removed', 'first flight completes after release')
  check(!flightGate.busy(ITEM.key) && !flightGate.locked(ITEM.key), 'concurrent success releases busy and lock')

  let releaseList: () => void = () => {}
  const listBarrier = new Promise<void>(resolve => { releaseList = resolve })
  const firstCell = makePorts({ folders: [ARCHIVE], list: async call => { if (call === 1) await listBarrier; return [ARCHIVE] }, get: async (_id, call) => call === 3 ? mailAt(42) : mailAt() })
  const secondItem = seekItem(null, 8)
  const secondCell = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 4 ? mailAt(42, { id: 8 }) : mailAt(null, { id: 8 }) })
  const reentryGate = new InboxActionGate()
  const firstFlight = reentryGate.run(ITEM, 'complete', [], firstCell.ports)
  check(reentryGate.busy(ITEM.key) && !reentryGate.busy(secondItem.key), 'different keys are not spuriously busy')
  await rejects(() => reentryGate.run(secondItem, 'complete', [], secondCell.ports), e => isAction(false)(e) && messageHas('正在准备归档文件夹')(e), 'shared gate refuses concurrent archive-folder resolution')
  check(secondCell.calls.get === 1 && secondCell.calls.list === 0 && secondCell.calls.move === 0 && !reentryGate.locked(secondItem.key), 'folder reentry refusal performs no target work')
  releaseList()
  check((await firstFlight).kind === 'removed', 'first key completes its archive')
  check((await reentryGate.run(secondItem, 'complete', [], secondCell.ports)).kind === 'removed' && secondCell.calls.move === 1, 'second key archives after the shared resolver is free')

  /* ---------------- gate: different gates are isolated ---------------- */
  let releaseIsolation: () => void = () => {}
  const isolationBarrier = new Promise<void>(resolve => { releaseIsolation = resolve })
  const isolationCell = makePorts({ folders: [ARCHIVE], get: async (_id, call) => { if (call === 1) await isolationBarrier; return call === 3 ? mailAt(42) : mailAt() } })
  const isolationGate1 = new InboxActionGate()
  const isolationGate2 = new InboxActionGate()
  const isolationFlight = isolationGate1.run(ITEM, 'complete', [], isolationCell.ports)
  check(isolationGate1.busy(ITEM.key) && !isolationGate2.busy(ITEM.key) && !isolationGate2.locked(ITEM.key), 'busy and lock state are per gate')
  releaseIsolation()
  await isolationFlight

  const lockCell = makePorts({ folders: [ARCHIVE], move: async () => { throw new SeekMailError('网络中断', 'network') } })
  const lockGate1 = new InboxActionGate()
  await rejects(() => lockGate1.run(ITEM, 'complete', [], lockCell.ports), isAction(true), 'one gate locks after an unknown move')
  const isolatedGate = new InboxActionGate()
  check(!isolatedGate.locked(ITEM.key), 'lock does not leak to another gate')
  const isolatedCell = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 3 ? mailAt(42) : mailAt() })
  check((await isolatedGate.run(ITEM, 'complete', [], isolatedCell.ports)).kind === 'removed', 'another gate can complete the same item independently')

  const uncertainCreateCell = makePorts({ folders: [], create: async () => { throw new SeekMailError('网络中断', 'network') } })
  const uncertainCreateGate = new InboxActionGate()
  await rejects(() => uncertainCreateGate.run(ITEM, 'complete', [], uncertainCreateCell.ports, { confirmCreateSeekArchive: async () => true }), isAction(true), 'create uncertainty locks its own gate')
  const otherCreateCell = makePorts({ folders: call => call >= 3 ? [ARCHIVE] : [], get: async (_id, call) => call === 4 ? mailAt(42) : mailAt() })
  const otherCreateGate = new InboxActionGate()
  check((await otherCreateGate.run(ITEM, 'complete', [], otherCreateCell.ports, { confirmCreateSeekArchive: async () => true })).kind === 'removed' && otherCreateCell.calls.create === 1, 'create uncertainty in one gate never blocks another gate')

  /* ---------------- shared resolver: other mailbox waits, ack recovers ---------------- */
  let sharedCreate = 0
  const sharedCell = makePorts({
    folders: call => call >= 5 ? [ARCHIVE] : [],
    create: async () => { sharedCreate++; throw new SeekMailError('网络中断', 'network') },
    get: async (id, call) => call === 7 ? mailAt(42, { id }) : mailAt(null, { id }),
  })
  const sharedGate = new InboxActionGate()
  let sharedConfirm = 0
  await rejects(() => sharedGate.run(ITEM, 'complete', [], sharedCell.ports, { confirmCreateSeekArchive: async () => { sharedConfirm++; return true } }), isAction(true), 'first mailbox create failure is uncertain')
  check(sharedGate.locked(ITEM.key) && sharedCreate === 1 && sharedConfirm === 1, 'first mailbox locks after one ambiguous create')
  const otherItem = seekItem(null, 8)
  await rejects(() => sharedGate.run(otherItem, 'complete', [], sharedCell.ports, { confirmCreateSeekArchive: async () => { sharedConfirm++; return true } }), e => isAction(false)(e) && messageHas('上次创建')(e), 'uncertain creation blocks another mailbox without creating')
  check(sharedCreate === 1 && sharedConfirm === 1 && sharedCell.calls.list === 3 && !sharedGate.locked(otherItem.key), 'shared resolver prevents a second create and does not lock the other item')
  sharedGate.acknowledge(otherItem.key)
  await rejects(() => sharedGate.run(otherItem, 'complete', [], sharedCell.ports, { confirmCreateSeekArchive: async () => { sharedConfirm++; return true } }), e => isAction(false)(e) && messageHas('上次创建')(e), 'acknowledging a non-owner does not clear create uncertainty')
  check(sharedCreate === 1 && sharedConfirm === 1 && sharedCell.calls.list === 4, 'non-owner acknowledgement is a resolver no-op')
  sharedGate.acknowledge(ITEM.key)
  check((await sharedGate.run(otherItem, 'complete', [], sharedCell.ports, { confirmCreateSeekArchive: async () => { sharedConfirm++; return true } })).kind === 'removed', 'explicit owner acknowledgement lets the other mailbox archive')
  check(sharedCreate === 1 && sharedCell.calls.move === 1 && sharedConfirm === 1, 'recovery uses the now-visible folder without creating again')

  const ownerCell = makePorts({ folders: [], create: async () => { throw new SeekMailError('网络中断', 'network') } })
  const ownerGate = new InboxActionGate()
  await rejects(() => ownerGate.run(ITEM, 'complete', [], ownerCell.ports, { confirmCreateSeekArchive: async () => true }), isAction(true), 'setup: archive-create uncertainty owns the resolver')
  const moveOwner = seekItem(null, 8)
  const moveOwnerCell = makePorts({ get: async () => mailAt(null, { id: 8 }), delete: async () => { throw new SeekMailError('网络中断', 'network') } })
  await rejects(() => ownerGate.run(moveOwner, 'delete', [], moveOwnerCell.ports), isAction(true), 'another item independently locks a move uncertainty')
  ownerGate.acknowledge(moveOwner.key)
  check(!ownerGate.locked(moveOwner.key), 'move owner acknowledgement unlocks its own item')
  const blockedByCreate = makePorts({ folders: [], get: async () => mailAt(null, { id: 8 }) })
  await rejects(() => ownerGate.run(moveOwner, 'complete', [], blockedByCreate.ports, { confirmCreateSeekArchive: async () => true }), e => isAction(false)(e) && messageHas('上次创建')(e), 'move acknowledgement does not clear archive-create ownership')
  check(ownerGate.locked(ITEM.key), 'original archive owner stays locked')
  ownerGate.acknowledge(ITEM.key)
  check(!ownerGate.locked(ITEM.key), 'archive owner acknowledgement clears create uncertainty')

  let releaseRaceList: () => void = () => {}
  const raceListBarrier = new Promise<void>(resolve => { releaseRaceList = resolve })
  let raceListEntered: () => void = () => {}
  const raceListReady = new Promise<void>(resolve => { raceListEntered = resolve })
  let raceCreate = 0
  const raceCell = makePorts({
    list: async call => { if (call === 3) { raceListEntered(); await raceListBarrier } return call >= 5 ? [ARCHIVE] : [] },
    create: async () => { raceCreate++; throw new SeekMailError('网络中断', 'network') },
    get: async (id, call) => call === 6 ? mailAt(42, { id }) : mailAt(null, { id }),
  })
  const raceGate = new InboxActionGate()
  let raceConfirm = 0
  const raceA = seekItem(null, 7)
  const raceB = seekItem(null, 8)
  await rejects(() => raceGate.run(raceA, 'complete', [], raceCell.ports, { confirmCreateSeekArchive: async () => { raceConfirm++; return true } }), isAction(true), 'race setup: A create result is unknown')
  check(raceGate.locked(raceA.key) && raceCreate === 1 && raceConfirm === 1, 'race setup locks A after one ambiguous create')
  const raceBFlight = raceGate.run(raceB, 'complete', [], raceCell.ports, { confirmCreateSeekArchive: async () => { raceConfirm++; return true } })
  await raceListReady
  const heldAck = raceGate.acknowledge(raceA.key)
  check(heldAck === false && raceGate.locked(raceA.key), 'owner acknowledgement is refused while the shared resolver is listing')
  releaseRaceList()
  await rejects(() => raceBFlight, e => isAction(false)(e) && messageHas('上次创建')(e), 'the held listing still sees the preserved create uncertainty')
  check(!raceGate.locked(raceB.key), 'held mailbox is not locked by A uncertainty')
  const recoveredAck = raceGate.acknowledge(raceA.key)
  check(recoveredAck === true && !raceGate.locked(raceA.key), 'idle owner acknowledgement clears both archive sets')
  check((await raceGate.run(raceB, 'complete', [], raceCell.ports, { confirmCreateSeekArchive: async () => { raceConfirm++; return true } })).kind === 'removed', 'after owner ack the next confirmation archives')
  check(raceCell.calls.move === 1 && raceCreate === 1 && raceConfirm === 2, 'race recovery re-confirms and performs exactly one move without a second create')
  check(raceCell.calls.list === 6 && raceCell.calls.get === 6, 'race recovery completes with the expected read/list counts')

  /* ---------------- bind ports: credential switches ---------------- */
  let bindCredential = 'A'
  const bindRaw = makePorts({ folders: [ARCHIVE], get: async (_id, call) => call === 3 ? mailAt(42) : mailAt() })
  const bound = bindSeekActionPorts(bindRaw.ports, () => bindCredential)
  const bindGate = new InboxActionGate()
  bindCredential = 'B'
  await rejects(() => bindGate.run(ITEM, 'complete', [], bound), e => isAction(false)(e) && messageHas('账户已变化')(e), 'bound ports reject a credential switch before any IO')
  check(bindRaw.calls.get === 0 && bindRaw.calls.list === 0 && bindRaw.calls.move === 0 && !bindGate.locked(ITEM.key), 'credential mismatch before IO performs nothing')
  bindCredential = 'A'
  const boundResult = await bindGate.run(ITEM, 'complete', [], bound)
  check(boundResult.kind === 'removed' && bindRaw.calls.get === 3 && bindRaw.calls.list === 2 && bindRaw.calls.move === 1, 'same bound ports work again for the original credential')

  let listCredential = 'A'
  const listRaw = makePorts({ folders: call => { if (call === 1) listCredential = 'B'; return [ARCHIVE] }, get: async (_id, call) => call === 4 ? mailAt(42) : mailAt() })
  const listBound = bindSeekActionPorts(listRaw.ports, () => listCredential)
  const listGate = new InboxActionGate()
  await rejects(() => listGate.run(ITEM, 'complete', [], listBound), e => isAction(false)(e) && messageHas('账户已变化')(e), 'credential change during a read port aborts after the await')
  check(listRaw.calls.get === 1 && listRaw.calls.list === 1 && listRaw.calls.move === 0 && !listGate.locked(ITEM.key), 'read-side credential change never reaches a move')
  listCredential = 'A'
  check((await listGate.run(ITEM, 'complete', [], listBound)).kind === 'removed' && listRaw.calls.move === 1, 'original credential can retry the read deliberately')

  let moveCredential = 'A'
  const moveRaw = makePorts({ folders: [ARCHIVE], move: async () => { moveCredential = 'B' }, get: async (_id, call) => call === 3 ? mailAt(42) : mailAt() })
  const moveBound = bindSeekActionPorts(moveRaw.ports, () => moveCredential)
  const moveGate = new InboxActionGate()
  await rejects(() => moveGate.run(ITEM, 'complete', [], moveBound), e => isAction(true)(e) && messageHas('账户已变化')(e), 'credential change during the move leaves the write uncertain')
  check(moveRaw.calls.move === 1 && moveGate.locked(ITEM.key) && !moveGate.busy(ITEM.key), 'bound move detects the switch and locks without retry')
  moveCredential = 'A'
  await rejects(() => moveGate.run(ITEM, 'complete', [], moveBound), isAction(true), 'locked credential-switch move performs no automatic retry')
  check(moveRaw.calls.move === 1, 'credential-switch lock prevents another move')

  let createCredential = 'A'
  const createRaw = makePorts({ folders: [], create: async () => { createCredential = 'B'; return ARCHIVE } })
  const createBound = bindSeekActionPorts(createRaw.ports, () => createCredential)
  const createGate = new InboxActionGate()
  await rejects(() => createGate.run(ITEM, 'complete', [], createBound, { confirmCreateSeekArchive: async () => true }), e => isAction(true)(e) && messageHas('创建结果待核对')(e), 'credential change during create is uncertain')
  check(createRaw.calls.create === 1 && createRaw.calls.list === 2 && createRaw.calls.move === 0 && createGate.locked(ITEM.key), 'created-folder credential switch never moves mail')
  createCredential = 'A'
  await rejects(() => createGate.run(ITEM, 'complete', [], createBound, { confirmCreateSeekArchive: async () => true }), isAction(true), 'uncertain create is not replayed after a credential switch')
  check(createRaw.calls.create === 1, 'credential-switch create is attempted only once')

  let verifyCredential = 'A'
  const verifyRaw = makePorts({ folders: call => { if (call === 3) verifyCredential = 'B'; return call >= 3 ? [ARCHIVE] : [] }, create: async () => ARCHIVE })
  const verifyBound = bindSeekActionPorts(verifyRaw.ports, () => verifyCredential)
  const verifyGate = new InboxActionGate()
  await rejects(() => verifyGate.run(ITEM, 'complete', [], verifyBound, { confirmCreateSeekArchive: async () => true }), e => isAction(true)(e) && messageHas('无法核对唯一目标')(e), 'credential change during create verification is uncertain')
  check(verifyRaw.calls.create === 1 && verifyRaw.calls.list === 3 && verifyRaw.calls.move === 0 && verifyGate.locked(ITEM.key), 'unverified create after a credential switch is locked')

  let readbackCredential = 'A'
  const readbackRaw = makePorts({ folders: [ARCHIVE], get: async (_id, call) => { if (call === 3) readbackCredential = 'B'; return call === 3 ? mailAt(42) : mailAt() } })
  const readbackBound = bindSeekActionPorts(readbackRaw.ports, () => readbackCredential)
  const readbackSwitchGate = new InboxActionGate()
  await rejects(() => readbackSwitchGate.run(ITEM, 'complete', [], readbackBound), e => isAction(true)(e) && messageHas('无法回读核对')(e), 'credential change during readback is uncertain')
  check(readbackRaw.calls.move === 1 && readbackRaw.calls.get === 3 && readbackSwitchGate.locked(ITEM.key), 'readback credential switch locks the committed move')

  let deleteCredential = 'A'
  const deleteSwitchRaw = makePorts({ delete: async () => { deleteCredential = 'B' } })
  const deleteBound = bindSeekActionPorts(deleteSwitchRaw.ports, () => deleteCredential)
  const deleteSwitchGate = new InboxActionGate()
  await rejects(() => deleteSwitchGate.run(ITEM, 'delete', [], deleteBound), e => isAction(true)(e) && messageHas('账户已变化')(e), 'credential change during delete is uncertain')
  check(deleteSwitchRaw.calls.delete === 1 && deleteSwitchGate.locked(ITEM.key), 'bound delete detects the credential switch')

  /* ---------------- external ports stay independent ---------------- */
  const account: ExternalAccount = { id: 'a'.repeat(32), provider: 'imap', name: 'Offline', address: 'offline@example.com', readOnly: false, createdAt: 1, imap: { host: 'imap.example.com', port: 993 }, smtp: { host: 'smtp.example.com', port: 465 } }
  const externalItem = externalUnified(account, { id: '5:7', folderId: 'imap:SU5CT1g', fromAddress: 'sender@example.com', subject: '邮件', isRead: false, isFlagged: false, hasAttachments: false })
  const externalCell = makePorts({
    get: async () => { throw new Error('seek get must not run') },
    list: async () => { throw new Error('seek list must not run') },
    create: async () => { throw new Error('seek create must not run') },
    move: async () => { throw new Error('seek move must not run') },
    read: async () => { throw new Error('seek read must not run') },
    delete: async () => { throw new Error('seek delete must not run') },
  })
  const externalGate = new InboxActionGate()
  check((await externalGate.run(externalItem, 'complete', [account], externalCell.ports)).kind === 'removed', 'external archive uses only the injected external move')
  check((await externalGate.run(externalItem, 'delete', [account], externalCell.ports)).kind === 'removed', 'external delete uses only the injected external move')
  check(externalCell.calls.external === 2 && externalCell.externalMoves.map(move => move.target).join(',') === 'archive,trash', 'external actions use archive and trash targets')
  check(externalCell.externalMoves[0]?.accountId === account.id && externalCell.externalMoves[0]?.folderId === externalItem.folderId && externalCell.externalMoves[0]?.id === externalItem.messageId, 'external move receives exact account, folder and message')
  check(externalCell.calls.get === 0 && externalCell.calls.list === 0 && externalCell.calls.create === 0 && externalCell.calls.move === 0 && externalCell.calls.read === 0 && externalCell.calls.delete === 0, 'external actions never touch Seek ports')

  const portCalls = cells.reduce((sum, cell) => sum + cell.calls.get + cell.calls.read + cell.calls.delete + cell.calls.list + cell.calls.create + cell.calls.move + cell.calls.external, 0)
  Script.exit({ suite: 'seek-archive-folder-offline', passed: checks.length, checks, injectedPortCalls: portCalls, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, smtpSends: 0 })
}
main().catch(error => Script.exit({ suite: 'seek-archive-folder-offline', passed: checks.length, failed: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 }))
