/**
 * Confirmed mail-chat actions only. The model may propose, the host asks the
 * user, and only then this executor writes. It never composes, sends, opens
 * folders or manages accounts: those handoffs stay in the native host.
 *
 * Every item is re-verified against its captured identity immediately before
 * its own write. Failures and unknown writes stop the remaining batch, are
 * never retried, and report `consumed: true` so the same proposal cannot be
 * submitted twice after a write may have landed.
 */
import { getMail, setRead, setFlag, moveMailToFolder, listFolders, SeekMailError } from './api'
import type { Folder, Mail } from './api'
import { unifiedKey } from './aggregate-inbox'
import type { UnifiedMail } from './aggregate-inbox'
import { InboxActionGate, InboxActionError } from './inbox-actions'
import type { InboxActionPorts } from './inbox-actions'
import { externalMailService } from './external-service'
import { ExternalMailError } from './external-types'
import type { ExternalAccount, ExternalMessage } from './external-types'
import { SeekArchiveFolderError } from './seek-archive-folder'
import { MAIL_CHAT_ACTION_LABELS } from './mail-chat-action-core'
import type { MailChatActionKind, MailChatActionOutcome, MailChatPendingAction } from './mail-chat-action-core'

export const MAIL_CHAT_EXECUTABLE_KINDS: readonly MailChatActionKind[] = [
  'markRead', 'markUnread', 'star', 'unstar', 'archive', 'delete', 'move', 'restore',
]
const EXECUTABLE = new Set<string>(MAIL_CHAT_EXECUTABLE_KINDS)
const MAX_SOURCES = 8

export class MailChatActionError extends Error {
  constructor(message: string) { super(message); this.name = 'MailChatActionError' }
}

/** Injected IO keeps all writes fakeable and never adds a second retry layer. */
export type MailChatActionIO = {
  getSeek: (id: number) => Promise<Mail>
  setSeekRead: (id: number, read: boolean) => Promise<void>
  setSeekFlag: (id: number, flagged: boolean) => Promise<void>
  moveSeek: (id: number, folderId: number | null) => Promise<void>
  listSeekFolders: () => Promise<Folder[]>
  getExternal: (accountId: string, folderId: string, id: string) => Promise<ExternalMessage>
  setExternalFlags: (accountId: string, folderId: string, id: string, patch: { isRead?: boolean; isFlagged?: boolean }) => Promise<ExternalMessage>
  gate: InboxActionGate
  /** Test seam for the archive/delete gate ports; production uses live ports. */
  portsFor?: (item: UnifiedMail, accounts: ExternalAccount[]) => InboxActionPorts | undefined
}

export type MailChatActionRunOptions = {
  /** Page/account scope. Must stay true through the write for a success. */
  current: () => boolean
  /** Called after every own write, including unknown outcomes, to refresh source captures. */
  changed: (sourceIds: string[]) => void
  confirmCreateSeekArchive: () => Promise<boolean>
  chooseSeekFolder?: (item: UnifiedMail) => Promise<number | null | undefined>
  /** Optional final target-impact confirmation. The host should show the exact folder (null = inbox) before writing. */
  confirmSeekMove?: (item: UnifiedMail, target: Folder | null) => Promise<boolean>
}

function liveIO(): MailChatActionIO {
  return {
    getSeek: getMail,
    setSeekRead: setRead,
    setSeekFlag: setFlag,
    moveSeek: moveMailToFolder,
    listSeekFolders: listFolders,
    getExternal: (accountId, folderId, id) => externalMailService.get(accountId, folderId, id),
    setExternalFlags: (accountId, folderId, id, patch) => externalMailService.flags(accountId, folderId, id, patch),
    gate: new InboxActionGate(),
  }
}

function folderKey(value: number | null | undefined): string { return value == null ? 'inbox' : String(value) }
function safeText(error: unknown): string {
  if (error instanceof MailChatActionError || error instanceof InboxActionError || error instanceof SeekMailError || error instanceof ExternalMailError || error instanceof SeekArchiveFolderError) return error.message
  return '操作未完成，请先核对服务器记录。'
}
function changedFailureOutcome(position: number, total: number, done: number, label: string): MailChatActionOutcome {
  const progress = done ? `已完成 ${done}/${total} 封。` : ''
  return {
    text: `${progress}第 ${position} 封${label}已提交，但来源状态刷新失败；已停止处理，剩余 ${total - position + 1} 封（含此封）未确认，不会自动重试。请刷新后核对。`,
    consumed: true,
  }
}
function beforeWriteOutcome(position: number, total: number, done: number, reason: string, retryable = true): MailChatActionOutcome {
  const progress = done ? `已完成 ${done}/${total} 封。` : ''
  return {
    text: `${progress}第 ${position} 封未执行：${reason}已停止处理，剩余 ${total - position + 1} 封（含此封）未执行。未修改这封邮件。`,
    // Nothing was written for this item. Keep the proposal available only when
    // no earlier item in this batch has already invalidated the source snapshot.
    consumed: !retryable || done > 0,
  }
}
function unknownOutcome(position: number, total: number, done: number, label: string, reason: string): MailChatActionOutcome {
  const progress = done ? `已完成 ${done}/${total} 封。` : ''
  return {
    text: `${progress}第 ${position} 封${label}结果未确认：${reason}已停止处理，剩余 ${total - position + 1} 封（含此封）未继续，不会自动重试。请先到服务商核对，不要重复提交。`,
    consumed: true,
  }
}

type Planned = {
  item: UnifiedMail
  sourceKind: 'seek' | 'external'
  sourceId: string
  folderId: string
  messageId: string
  seekId?: number
  mailboxId?: number
  accountId?: string
}

function planOne(item: UnifiedMail, accounts: ExternalAccount[], kind: MailChatActionKind): Planned {
  if (!item || typeof item !== 'object') throw new MailChatActionError('邮件来源无效，请刷新后重新选择。')
  if (typeof item.key !== 'string' || !item.key || item.key !== unifiedKey(item.sourceId, item.folderId, item.messageId)) throw new MailChatActionError('邮件复合身份无效，请刷新后重试。')
  if (typeof item.messageId !== 'string' || !item.messageId || typeof item.folderId !== 'string' || !item.folderId) throw new MailChatActionError('邮件位置或编号无效，请刷新后重试。')
  if (item.sourceKind === 'seek') {
    const id = Number(item.messageId)
    const mailboxId = Number(item.mailboxId)
    if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== item.messageId) throw new MailChatActionError('Seek 邮件编号无效，请刷新后重试。')
    if (!Number.isSafeInteger(mailboxId) || mailboxId <= 0) throw new MailChatActionError('Seek 邮箱编号无效，请刷新后重试。')
    if (item.sourceId !== `seek:${mailboxId}`) throw new MailChatActionError('邮件来源邮箱不匹配，请刷新后重试。')
    if (item.folderId !== 'inbox' && !/^[1-9]\d*$/.test(item.folderId)) throw new MailChatActionError('邮件文件夹身份无效，请刷新后重试。')
    const header = item.seekMail
    if (header && (header.id !== id || header.mailboxId !== mailboxId || folderKey(header.folderId) !== item.folderId)) throw new MailChatActionError('邮件身份与当前邮箱或文件夹不匹配，请刷新后重试。')
    return { item, sourceKind: 'seek', sourceId: item.sourceId, folderId: item.folderId, messageId: item.messageId, seekId: id, mailboxId }
  }
  if (item.sourceKind !== 'external') throw new MailChatActionError('邮件来源类型无效，请刷新后重试。')
  if (!item.accountId) throw new MailChatActionError('邮件账户身份缺失，请刷新后重试。')
  const account = accounts.find(value => value.id === item.accountId)
  if (!account) throw new MailChatActionError('账户已移除，请刷新后重试。')
  if (item.sourceId !== `external:${account.id}`) throw new MailChatActionError('邮件来源账户不匹配，请刷新后重试。')
  if (account.readOnly) throw new MailChatActionError('此账户以只读模式连接，不能修改或移动邮件。请重新授权后再试。')
  const header = item.externalMail
  if (!header || header.id !== item.messageId || header.folderId !== item.folderId || (header.accountId !== undefined && header.accountId !== account.id)) throw new MailChatActionError('邮件身份与当前账户或文件夹不匹配，请刷新后重试。')
  if (kind === 'move' || kind === 'restore') throw new MailChatActionError('外部邮箱暂不支持在这里移动或恢复邮件，请使用原生文件夹或官方客户端；未执行任何修改。')
  return { item, sourceKind: 'external', sourceId: item.sourceId, folderId: item.folderId, messageId: item.messageId, accountId: account.id }
}

function doneText(kind: MailChatActionKind, count: number): string {
  switch (kind) {
    case 'markRead': return `已将 ${count} 封邮件标为已读。`
    case 'markUnread': return `已将 ${count} 封邮件标为未读。`
    case 'star': return `已为 ${count} 封邮件添加星标。`
    case 'unstar': return `已取消 ${count} 封邮件的星标。`
    case 'archive': return `已归档 ${count} 封邮件。`
    case 'delete': return `已删除 ${count} 封邮件。`
    case 'move': return `已移动 ${count} 封邮件。`
    case 'restore': return `已将 ${count} 封邮件移回收件箱。`
    default: return `已处理 ${count} 封邮件。`
  }
}

export class MailChatActionExecutor {
  private readonly io: MailChatActionIO
  private running = false
  constructor(io: Partial<MailChatActionIO> = {}) {
    const live = liveIO()
    this.io = { ...live, ...io, gate: io.gate || live.gate }
  }

  private isCurrent(options: MailChatActionRunOptions): boolean {
    try { return options.current() === true } catch { return false }
  }

  /** Notify the host so its source capture gets a new generation. */
  private notify(options: MailChatActionRunOptions, sourceIds: string[]): boolean {
    const unique = [...new Set(sourceIds)]
    if (!unique.length) return true
    try { options.changed(unique); return true } catch { return false }
  }

  private async fresh(plan: Planned, accounts: ExternalAccount[]): Promise<void> {
    if (plan.sourceKind === 'seek') {
      const mail = await this.io.getSeek(plan.seekId!)
      if (mail.id !== plan.seekId || mail.mailboxId !== plan.mailboxId || folderKey(mail.folderId) !== plan.folderId) throw new MailChatActionError('服务器邮件与当前邮箱或文件夹不匹配，请刷新后再试。')
      return
    }
    const account = accounts.find(value => value.id === plan.accountId)
    if (!account) throw new MailChatActionError('账户已移除，请刷新后再试。')
    if (account.readOnly) throw new MailChatActionError('此账户以只读模式连接，不能修改或移动邮件。')
    const mail = await this.io.getExternal(plan.accountId!, plan.folderId, plan.messageId)
    if (mail.id !== plan.messageId || mail.folderId !== plan.folderId || (mail.accountId !== undefined && mail.accountId !== plan.accountId)) throw new MailChatActionError('服务器邮件与当前账户或文件夹不匹配，请刷新后再试。')
  }

  private async writeFlag(plan: Planned, kind: MailChatActionKind): Promise<ExternalMessage | undefined> {
    const read = kind === 'markRead' ? true : kind === 'markUnread' ? false : undefined
    const flagged = kind === 'star' ? true : kind === 'unstar' ? false : undefined
    if (plan.sourceKind === 'seek') {
      if (read !== undefined) await this.io.setSeekRead(plan.seekId!, read)
      else await this.io.setSeekFlag(plan.seekId!, flagged!)
      return undefined
    }
    return await this.io.setExternalFlags(plan.accountId!, plan.folderId, plan.messageId, read !== undefined ? { isRead: read } : { isFlagged: flagged })
  }

  /** Seek writes have no service-level read-back; external flags already do. Verify both contracts. */
  private async readBackFlag(plan: Planned, kind: MailChatActionKind, external?: ExternalMessage): Promise<void> {
    const read = kind === 'markRead' ? true : kind === 'markUnread' ? false : undefined
    const flagged = kind === 'star' ? true : kind === 'unstar' ? false : undefined
    if (plan.sourceKind === 'seek') {
      const mail = await this.io.getSeek(plan.seekId!)
      if (mail.id !== plan.seekId || mail.mailboxId !== plan.mailboxId || folderKey(mail.folderId) !== plan.folderId || (read !== undefined && mail.isRead !== read) || (flagged !== undefined && mail.isFlagged !== flagged)) throw new MailChatActionError('邮件标记回读与请求不一致，结果未确认。')
      return
    }
    if (!external || external.id !== plan.messageId || external.folderId !== plan.folderId || (external.accountId !== undefined && external.accountId !== plan.accountId) || (read !== undefined && external.isRead !== read) || (flagged !== undefined && external.isFlagged !== flagged)) throw new MailChatActionError('邮件标记回读与请求不一致，结果未确认。')
  }

  async run(action: MailChatPendingAction, accounts: ExternalAccount[], options: MailChatActionRunOptions): Promise<MailChatActionOutcome> {
    if (this.running) return { text: '已有邮件操作正在进行，请稍候再试。', consumed: false }
    this.running = true
    try { return await this.runBatch(action, accounts, options) } finally { this.running = false }
  }

  private async runBatch(action: MailChatPendingAction, accounts: ExternalAccount[], options: MailChatActionRunOptions): Promise<MailChatActionOutcome> {
    if (!action || typeof action !== 'object' || !EXECUTABLE.has(action.kind)) return { text: '该操作需要使用原生页面或由主界面处理；这里未执行任何修改。', consumed: false }
    const references = Array.isArray(action.references) ? action.references : []
    if (!references.length) return { text: '没有可以操作的邮件来源；未执行任何修改。', consumed: false }
    if (references.length > MAX_SOURCES) return { text: `一次最多只能操作 ${MAX_SOURCES} 封明确来源的邮件；未执行任何修改。`, consumed: false }
    // Seek's unified folder id falls back to "inbox" when folderId is null, so a
    // sent/spam/trash row can look like inbox. Never claim or perform a restore
    // from that ambiguous fallback; the user must verify in native folders.
    if (action.kind === 'restore' && references.some(reference => reference && reference.item && reference.item.sourceKind === 'seek' && reference.item.folderId === 'inbox')) return { text: 'Seek 邮件的“收件箱”标记也可能是已发送、垃圾邮件或回收箱的 folderId=null 回退，无法确认当前位置，因此不能在这里恢复。请使用原生文件夹管理核对；未执行任何修改。', consumed: false }
    const plans: Planned[] = []
    const seen = new Set<string>()
    for (let index = 0; index < references.length; index++) {
      try {
        const plan = planOne(references[index].item, accounts, action.kind)
        if (seen.has(plan.item.key)) throw new MailChatActionError('同一封邮件被重复指定；未执行任何修改。')
        seen.add(plan.item.key)
        plans.push(plan)
      } catch (error) {
        return { text: `第 ${index + 1} 封来源无效：${safeText(error)}未执行任何修改。`, consumed: false }
      }
    }

    const total = plans.length
    const label = MAIL_CHAT_ACTION_LABELS[action.kind]
    let done = 0
    let skipped = 0

    for (let index = 0; index < plans.length; index++) {
      const plan = plans[index]
      const position = index + 1
      if (!this.isCurrent(options)) return beforeWriteOutcome(position, total, done, '页面或账户已变化，未提交此邮件。')

      if (action.kind === 'archive' || action.kind === 'delete') {
        try { await this.fresh(plan, accounts) } catch (error) { return beforeWriteOutcome(position, total, done, `发送前核对未通过：${safeText(error)}`) }
        if (!this.isCurrent(options)) return beforeWriteOutcome(position, total, done, '页面或账户已变化，未提交此邮件。')
        const ports = this.io.portsFor ? this.io.portsFor(plan.item, accounts) : undefined
        try {
          const result = await this.io.gate.run(plan.item, action.kind === 'archive' ? 'complete' : 'delete', accounts, ports, {
            isCurrent: options.current,
            confirmCreateSeekArchive: options.confirmCreateSeekArchive,
          })
          if (result.kind === 'cancelled') return beforeWriteOutcome(position, total, done, '已取消归档操作，未移动此邮件。')
        } catch (error) {
          const uncertain = error instanceof InboxActionError ? error.uncertain : true
          if (uncertain) {
            this.notify(options, [plan.sourceId])
            return unknownOutcome(position, total, done, label, safeText(error))
          }
          return beforeWriteOutcome(position, total, done, safeText(error))
        }
        if (!this.notify(options, [plan.sourceId])) return changedFailureOutcome(position, total, done, label)
        if (!this.isCurrent(options)) return unknownOutcome(position, total, done, label, '邮件已提交，但页面或账户已变化，结果需核对。')
        done++
        continue
      }

      if (action.kind === 'markRead' || action.kind === 'markUnread' || action.kind === 'star' || action.kind === 'unstar') {
        try { await this.fresh(plan, accounts) } catch (error) { return beforeWriteOutcome(position, total, done, `发送前核对未通过：${safeText(error)}`) }
        if (!this.isCurrent(options)) return beforeWriteOutcome(position, total, done, '页面或账户已变化，未提交此邮件。')
        let external: ExternalMessage | undefined
        try { external = await this.writeFlag(plan, action.kind) } catch (error) {
          this.notify(options, [plan.sourceId])
          return unknownOutcome(position, total, done, label, safeText(error))
        }
        if (!this.notify(options, [plan.sourceId])) return changedFailureOutcome(position, total, done, label)
        try { await this.readBackFlag(plan, action.kind, external) } catch (error) {
          return unknownOutcome(position, total, done, label, `邮件标记回读核对失败：${safeText(error)}`)
        }
        if (!this.isCurrent(options)) return unknownOutcome(position, total, done, label, '邮件标记请求已提交并回读，但页面或账户已变化，结果需核对。')
        done++
        continue
      }

      let target: number | null = null
      let targetFolder: Folder | null = null
      if (action.kind === 'restore') {
        // Defense in depth: the batch preflight refuses this ambiguous fallback.
        if (plan.folderId === 'inbox') return beforeWriteOutcome(position, total, done, '无法确认这封 Seek 邮件的当前位置，不能在这里恢复。请使用原生文件夹管理核对；未移动此邮件。')
        target = null
      } else if (action.kind === 'move') {
        if (!options.chooseSeekFolder) return beforeWriteOutcome(position, total, done, '无法打开原生文件夹选择；未移动此邮件。')
        if (!this.isCurrent(options)) return beforeWriteOutcome(position, total, done, '页面或账户已变化，未打开文件夹选择。')
        let selected: number | null | undefined
        try { selected = await options.chooseSeekFolder(plan.item) } catch { return beforeWriteOutcome(position, total, done, '文件夹选择已中断，未移动此邮件。') }
        // undefined means the native chooser was dismissed; null is its explicit
        // 收件箱 choice, so it is a real target rather than a cancellation.
        if (selected === undefined) return beforeWriteOutcome(position, total, done, '未选择目标文件夹，已取消移动。')
        if (selected === null) {
          if (plan.folderId === 'inbox') return beforeWriteOutcome(position, total, done, 'Seek 的空文件夹编号不能核实系统位置，无法判断是否已经在收件箱；请先在原生文件夹管理核对，未移动此邮件。')
          target = null
        } else {
          if (!Number.isSafeInteger(selected) || selected <= 0) return beforeWriteOutcome(position, total, done, '目标文件夹无效，未移动此邮件。')
          if (String(selected) === plan.folderId) { skipped++; continue }
          let folders: Folder[]
          try { folders = await this.io.listSeekFolders() } catch (error) { return beforeWriteOutcome(position, total, done, `无法再次确认目标文件夹：${safeText(error)}`) }
          const matched = folders.find(folder => folder.id === selected)
          if (!matched) return beforeWriteOutcome(position, total, done, '目标文件夹已变化，未移动此邮件。请重新选择。')
          target = selected
          targetFolder = matched
        }
      }

      try { await this.fresh(plan, accounts) } catch (error) { return beforeWriteOutcome(position, total, done, `发送前核对未通过：${safeText(error)}`) }
      if (!this.isCurrent(options)) return beforeWriteOutcome(position, total, done, '页面或账户已变化，未提交此邮件。')
      if (action.kind === 'move' && options.confirmSeekMove) {
        let confirmed: boolean
        try { confirmed = await options.confirmSeekMove(plan.item, targetFolder) } catch { return beforeWriteOutcome(position, total, done, '移动目标确认已中断，未移动此邮件。') }
        if (!confirmed) return beforeWriteOutcome(position, total, done, '已取消移动。')
        if (!this.isCurrent(options)) return beforeWriteOutcome(position, total, done, '确认期间页面或账户已变化，未提交此邮件。')
        // Confirmation can stay open; re-read the source before the write.
        try { await this.fresh(plan, accounts) } catch (error) { return beforeWriteOutcome(position, total, done, `确认后核对未通过：${safeText(error)}`) }
        if (!this.isCurrent(options)) return beforeWriteOutcome(position, total, done, '页面或账户已变化，未提交此邮件。')
      }

      try { await this.io.moveSeek(plan.seekId!, target) } catch (error) {
        this.notify(options, [plan.sourceId])
        return unknownOutcome(position, total, done, label, safeText(error))
      }
      if (!this.notify(options, [plan.sourceId])) return changedFailureOutcome(position, total, done, label)
      if (!this.isCurrent(options)) return unknownOutcome(position, total, done, label, '移动请求已提交，但页面或账户已变化，结果需核对。')
      const expected = target === null ? 'inbox' : String(target)
      try {
        const after = await this.io.getSeek(plan.seekId!)
        if (after.id !== plan.seekId || after.mailboxId !== plan.mailboxId || folderKey(after.folderId) !== expected) throw new MailChatActionError('服务器返回的位置与请求不一致。')
      } catch (error) {
        return unknownOutcome(position, total, done, label, `移动请求已提交，但回读核对失败：${safeText(error)}`)
      }
      if (!this.isCurrent(options)) return unknownOutcome(position, total, done, label, '移动请求已提交并回读，但页面或账户已变化，结果需核对。')
      done++
    }

    if (!done) return { text: '没有需要处理的邮件；未执行任何修改。', consumed: false }
    const note = action.kind === 'delete' && plans.some(plan => plan.sourceKind === 'seek') ? ' Seek 删除可能不可恢复，请以服务端记录为准。' : ''
    return { text: `${doneText(action.kind, done)}${skipped ? `另有 ${skipped} 封无需修改，已跳过。` : ''}${note}`, consumed: true }
  }
}

/** Shared session executor for the native host. Inject a fake in offline tests. */
export const mailChatActionExecutor = new MailChatActionExecutor()
