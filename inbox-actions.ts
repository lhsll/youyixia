import { getKey, getMail, setRead, deleteMail, listFolders, createFolder, moveMailToFolder, SeekMailError } from './api'
import type { Mail } from './api'
import { SeekArchiveFolderResolver, SeekArchiveFolderError, selectSeekArchiveFolder } from './seek-archive-folder'
import type { SeekArchiveFolderPorts } from './seek-archive-folder'
import { unifiedKey } from './aggregate-inbox'
import type { UnifiedMail, InboxMode } from './aggregate-inbox'
import { ExternalMailError } from './external-types'
import type { ExternalAccount } from './external-types'
import { externalMailService } from './external-service'

// A live reader may retain filtered-out headers for read/unread or star/unstar round trips.
// visibleInboxItems still hides them; absent/stale identities never get appended.
export function applyInboxUpdate(items: UnifiedMail[], updated: UnifiedMail, mode: InboxMode, previousKey = updated.key, retainFiltered = false): UnifiedMail[] {
  const previous = items.find(item => item.key === previousKey)
  if (!previous || previous.sourceId !== updated.sourceId || previous.messageId !== updated.messageId) return items
  const keep = previous.folderId === updated.folderId && (retainFiltered || mode === 'all' || (mode === 'unread' ? !updated.isRead : updated.isFlagged))
  return keep ? items.map(item => item.key === previousKey ? updated : item) : items.filter(item => item.key !== previousKey)
}
export type InboxAction = 'complete' | 'delete'
export type InboxActionResult = { kind: 'updated'; mail: Mail } | { kind: 'removed' } | { kind: 'cancelled' }
export type InboxActionOptions = {
  confirmCreateSeekArchive?: () => Promise<boolean>
  /** Called only after confirmation and fresh source/target preflight, before moving. */
  onPrepared?: () => void
  isCurrent?: () => boolean
}
export class InboxActionError extends Error {
  constructor(message: string, public uncertain = false) { super(message); this.name = 'InboxActionError' }
}
function seekIdentity(item: UnifiedMail): number {
  const id = Number(item.messageId), box = item.mailboxId
  if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== item.messageId || !Number.isSafeInteger(box) || !box || box <= 0 || item.sourceId !== `seek:${box}` || (item.seekMail && (item.seekMail.id !== id || item.seekMail.mailboxId !== box))) throw new InboxActionError('邮件身份与当前邮箱不匹配，请刷新后重试。')
  return id
}
export function inboxActionCapabilities(item: UnifiedMail, accounts: ExternalAccount[]) {
  let reason = ''
  if (item.sourceKind === 'seek') { try { seekIdentity(item) } catch { reason = '邮件身份无效，请刷新。' } }
  else {
    const account = accounts.find(value => value.id === item.accountId)
    if (!account || item.sourceId !== `external:${account.id}`) reason = '账户已移除或邮件来源不匹配，请刷新。'
    else if (account.readOnly) reason = '此账户以只读模式连接，不能归档或删除邮件。'
    else if (!item.externalMail || item.externalMail.id !== item.messageId || item.externalMail.folderId !== item.folderId) reason = '邮件身份与当前文件夹不匹配，请刷新。'
  }
  if (item.key !== unifiedKey(item.sourceId, item.folderId, item.messageId)) reason = '邮件复合身份无效，请刷新后重试。'
  return {
    canComplete: !reason, canDelete: !reason, reason,
    completeLabel: '归档邮件',
    completeHint: item.sourceKind === 'seek' ? '归档会移入自定义“归档”文件夹，不改变已读或星标状态；文件夹不存在时先确认创建。这是文件夹整理，不是服务端 archived 状态。' : '归档会移至服务商明确的归档文件夹；删除会移入垃圾箱。不支持安全移动的服务器将保留原邮件并说明原因。',
    deleteMessage: item.sourceKind === 'seek' ? '将调用 Seek Mail 的服务器删除接口，可能不可恢复；不会自动重试。' : '将把这一封邮件移入服务商明确的垃圾箱，不会清空其他邮件；不会自动重试。',
    completeRemoves: true,
  }
}
export type InboxActionPorts = SeekArchiveFolderPorts & {
  getSeek: (id: number) => Promise<Mail>
  // Retained as an injectable guard: archiving must never call the read flag port.
  readSeek: (id: number, value: boolean) => Promise<void>
  moveSeek: (id: number, folderId: number) => Promise<void>
  deleteSeek: (id: number) => Promise<void>
  moveExternal: (accountId: string, folderId: string, id: string, target: 'archive' | 'trash') => Promise<void>
}
export function bindSeekActionPorts(ports: InboxActionPorts, getCredential: () => string): InboxActionPorts {
  const credential = getCredential()
  let writing = false
  const assertCurrent = () => { if (getCredential() !== credential) throw new InboxActionError('账户已变化，请返回当前账户核对操作结果。', writing) }
  return {
    ...ports,
    getSeek: async id => { assertCurrent(); const mail = await ports.getSeek(id); assertCurrent(); return mail },
    readSeek: async (id, value) => { assertCurrent(); writing = true; await ports.readSeek(id, value); assertCurrent() },
    deleteSeek: async id => { assertCurrent(); writing = true; await ports.deleteSeek(id); assertCurrent() },
    listSeekFolders: async () => { assertCurrent(); const folders = await ports.listSeekFolders(); assertCurrent(); return folders },
    createSeekFolder: async name => { assertCurrent(); writing = true; const folder = await ports.createSeekFolder(name); assertCurrent(); return folder },
    moveSeek: async (id, folderId) => { assertCurrent(); writing = true; await ports.moveSeek(id, folderId); assertCurrent() },
  }
}
function livePorts(item: UnifiedMail): InboxActionPorts {
  const ports: InboxActionPorts = { getSeek: getMail, readSeek: setRead, deleteSeek: deleteMail, listSeekFolders: listFolders, createSeekFolder: name => createFolder({ name }), moveSeek: moveMailToFolder, moveExternal: (accountId, folder, id, target) => externalMailService.moveSpecial(accountId, folder, id, target) }
  return item.sourceKind === 'seek' ? bindSeekActionPorts(ports, getKey) : ports
}
function safeError(error: unknown): string { return error instanceof SeekMailError || error instanceof ExternalMailError || error instanceof InboxActionError || error instanceof SeekArchiveFolderError ? error.message : '操作未完成，请先核对服务器记录。' }
function uncertainError(error: unknown): boolean {
  if (error instanceof SeekMailError) return ['network', 'timeout', 'server', 'unknown', 'redirect'].includes(error.code)
  if (error instanceof ExternalMailError) return error.uncertain || ['network', 'unknown', 'storage'].includes(error.code)
  return true
}

// This gate is session-only, separate from the durable SMTP pending-send locks.
// Confirm before calling run('delete'). Delete cancellation never reaches an IO port.
// Seek archive cancellation may perform folder/source reads, never any write.
export class InboxActionGate {
  private busyKeys = new Set<string>()
  private uncertainKeys = new Set<string>()
  private archiveFolder = new SeekArchiveFolderResolver()
  private uncertainArchiveKeys = new Set<string>()
  busy(key: string) { return this.busyKeys.has(key) }
  locked(key: string) { return this.uncertainKeys.has(key) }
  acknowledge(key: string) {
    if (this.busy(key)) return false
    if (this.uncertainArchiveKeys.has(key) && !this.archiveFolder.acknowledge()) return false
    this.uncertainKeys.delete(key); this.uncertainArchiveKeys.delete(key); return true
  }
  async run(item: UnifiedMail, action: InboxAction, accounts: ExternalAccount[], ports?: InboxActionPorts, options: InboxActionOptions = {}): Promise<InboxActionResult> {
    if (this.busy(item.key)) throw new InboxActionError('此邮件正在处理中，请勿重复操作。')
    if (this.locked(item.key)) throw new InboxActionError('上一操作结果待核对，请先到服务商检查，再显式解锁。', true)
    const capability = inboxActionCapabilities(item, accounts)
    if (action !== 'complete' && action !== 'delete') throw new InboxActionError('邮件操作无效。')
    if (capability.reason) throw new InboxActionError(capability.reason)
    ports = ports || livePorts(item)
    this.busyKeys.add(item.key)
    let writing = false
    const assertCurrent = () => { if (options.isCurrent && !options.isCurrent()) throw new InboxActionError('页面或账户已变化，未提交邮件移动。') }
    try {
      assertCurrent()
      if (item.sourceKind === 'seek') {
        const id = seekIdentity(item)
        const current = await ports.getSeek(id)
        assertCurrent()
        if (current.id !== id || current.mailboxId !== item.mailboxId || (current.folderId == null ? 'inbox' : String(current.folderId)) !== item.folderId) throw new InboxActionError('服务器邮件与当前邮箱或文件夹不匹配，未执行操作。')
        if (action === 'delete') { writing = true; await ports.deleteSeek(id); return { kind: 'removed' } }
        const target = await this.archiveFolder.resolve(ports, options.confirmCreateSeekArchive, assertCurrent, async () => {
          const beforeCreate = await ports!.getSeek(id)
          assertCurrent()
          if (beforeCreate.id !== id || beforeCreate.mailboxId !== item.mailboxId || (beforeCreate.folderId == null ? 'inbox' : String(beforeCreate.folderId)) !== item.folderId) throw new InboxActionError('邮件已离开原位置，未创建归档文件夹，也未移动邮件。')
        })
        if (!target) return { kind: 'cancelled' }
        assertCurrent()
        if (String(target.id) === item.folderId) throw new InboxActionError('这封邮件已在“归档”文件夹，无需重复归档。')
        // Confirmation/create can take time. Recheck both identities immediately
        // before moving; never trust the original header or a remembered folder ID.
        const fresh = await ports.getSeek(id)
        assertCurrent()
        if (fresh.id !== id || fresh.mailboxId !== item.mailboxId || (fresh.folderId == null ? 'inbox' : String(fresh.folderId)) !== item.folderId) throw new InboxActionError('邮件已离开原邮箱或文件夹，未执行归档。')
        const destination = selectSeekArchiveFolder(await ports.listSeekFolders())
        assertCurrent()
        if (!destination || destination.id !== target.id) throw new InboxActionError('“归档”文件夹已变化，请刷新后重试，未移动邮件。')
        options.onPrepared?.()
        assertCurrent()
        writing = true
        await ports.moveSeek(id, target.id)
        let updated: Mail
        try { updated = await ports.getSeek(id) } catch { throw new InboxActionError('归档请求已提交，但无法回读核对；请检查源文件夹和“归档”文件夹，不要重复移动。', true) }
        if (updated.id !== id || updated.mailboxId !== item.mailboxId || updated.folderId !== target.id) throw new InboxActionError('服务器返回的归档位置不一致，请在网页核对后再解锁。', true)
        return { kind: 'removed' }
      }
      writing = true
      await ports.moveExternal(item.accountId!, item.folderId, item.messageId, action === 'delete' ? 'trash' : 'archive')
      return { kind: 'removed' }
    } catch (error) {
      const uncertain = error instanceof SeekArchiveFolderError ? error.uncertain : writing && ((error instanceof InboxActionError && error.uncertain) || uncertainError(error))
      if (uncertain) {
        this.uncertainKeys.add(item.key)
        if (error instanceof SeekArchiveFolderError) this.uncertainArchiveKeys.add(item.key)
      }
      throw new InboxActionError(safeError(error), uncertain)
    } finally { this.busyKeys.delete(item.key) }
  }
}
