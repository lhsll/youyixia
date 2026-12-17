/** Native mail IO. Never exposes credentials/config/session objects to chat prompts. */
import { getKey, listMails, getMailForReader, listFolders, LIST_LIMIT } from './api'
import type { Mailbox, Folder } from './api'
import { externalMailService } from './external-service'
import type { ExternalAccount, ExternalFolder } from './external-types'
import { inlineImageDataUris } from './mail-inline-images'
import type { ReaderMessage } from './reader-model'
import type { ReaderRenderContext } from './mail-render-cache'
import { selectSeekArchiveFolder } from './seek-archive-folder'
import { selectMailChatExternalFolder, planMailChatExternalFolders, planMailChatSeekFolders } from './mail-chat-folders'
import type { MailChatExternalFolderEntry, MailChatExternalFolderPlan, MailChatSeekFolderEntry } from './mail-chat-folders'
import { seekUnified, externalUnified, unifiedKey } from './aggregate-inbox'
import type { UnifiedMail } from './aggregate-inbox'
import { cachedUnifiedHeaders, seekCacheScope, cacheGeneration, externalCacheId } from './mail-cache-bridge'
import { plainBody } from './mail/richtext'
import { MAIL_CHAT_LIMITS, MAIL_CHAT_FOLDER_LABELS, mergeMailChatHits } from './mail-chat-core'
import type { MailChatPlan } from './mail-chat-core'
import { MailChatError } from './mail-chat-runtime'

/** Complete reader data stays outside the bounded AI references and prompts. */
export type MailChatReaderContent = { mail: ReaderMessage; plainText: string; inlineImages?: Record<string, string>; renderContext?: ReaderRenderContext }
export type MailChatSourceIO = {
  getKey: typeof getKey; seekScope: typeof seekCacheScope; generation: typeof cacheGeneration
  headers: typeof cachedUnifiedHeaders; listSeek: typeof listMails; readSeek: typeof getMailForReader; listSeekFolders: typeof listFolders
  seekHeader: typeof seekUnified
  external: Pick<typeof externalMailService, 'cacheScope' | 'inbox' | 'folders' | 'specialFolder' | 'list' | 'getForReader'>
}
const nativeIO: MailChatSourceIO = { getKey, seekScope: seekCacheScope, generation: cacheGeneration, headers: cachedUnifiedHeaders, listSeek: listMails, readSeek: getMailForReader, listSeekFolders: listFolders, seekHeader: seekUnified, external: externalMailService }
type Target = { id: string; scope: string; generation: string; box?: Mailbox; account?: ExternalAccount }
type SeekFolderParam = 'inbox' | 'sent' | 'trash' | 'spam'
type SearchJob = {
  target: Target
  label: string
  priority: number
  /** External provider folder id. */
  folderId?: string
  /** Seek custom folder id. */
  seekFolderId?: number
  /** Seek documented built-in folder filter. */
  seekFolder?: SeekFolderParam
  offset: number
  cursor?: string
  visited: Set<string>
  pages: number
  succeeded: number
  done: boolean
}
const CACHE_UNKNOWN = '本地缓存（位置未核实）'
const LOADED_UNKNOWN = '当前已加载（位置未核实）'

export class MailChatSource {
  private targets: Target[] = []
  private unavailable = 0
  private omitted = 0
  constructor(private input: { items: UnifiedMail[]; boxes: Mailbox[]; accounts: ExternalAccount[]; sourceFilter: string }, private io: MailChatSourceIO = nativeIO) {
    const all = [
      ...input.boxes.map(box => ({ id: `seek:${box.id}`, box, account: undefined as ExternalAccount | undefined })),
      ...input.accounts.map(account => ({ id: `external:${account.id}`, account, box: undefined as Mailbox | undefined })),
    ].filter(target => input.sourceFilter === 'all' || input.sourceFilter === target.id)
    this.omitted = Math.max(0, all.length - MAIL_CHAT_LIMITS.accounts)
    for (const target of all.slice(0, MAIL_CHAT_LIMITS.accounts)) {
      try {
        const scope = target.account ? this.io.external.cacheScope(target.account.id) : this.io.seekScope(this.io.getKey())
        if (!scope) { this.unavailable++; continue }
        this.targets.push({ ...target, scope, generation: this.io.generation(scope) })
      } catch { this.unavailable++ }
    }
  }
  private scopeOf(target: Target): string | undefined {
    try {
      const scope = target.account ? this.io.external.cacheScope(target.account.id) : this.io.seekScope(this.io.getKey())
      return scope || undefined
    } catch { return undefined }
  }
  current(): boolean {
    try {
      return this.targets.every(target => this.scopeOf(target) === target.scope && this.io.generation(target.scope) === target.generation)
    } catch { return false }
  }
  /**
   * Call only after a user-confirmed write on these sources. It refreshes the
   * captured local cache generation without re-reading mail. A replaced/removed
   * credential (different cache scope) is never tolerated: that target stays
   * stale. Existing targets that share the same scope are refreshed together so
   * `current()` remains internally consistent. No account or folder is added.
   * Returns true only when every matched requested source is current again.
   */
  refreshAfterOwnMutation(sourceIds: string[]): boolean {
    if (!Array.isArray(sourceIds) || !sourceIds.length) return false
    const wanted = new Set(sourceIds.filter(value => typeof value === 'string'))
    if (!wanted.size) return false
    const requested = this.targets.filter(target => wanted.has(target.id))
    if (!requested.length) return false
    const scopes = new Map<string, Target[]>()
    for (const target of requested) {
      if (this.scopeOf(target) !== target.scope) continue
      const group = scopes.get(target.scope)
      if (group) group.push(target)
      else scopes.set(target.scope, [target])
    }
    let refreshed = 0
    for (const [scope, group] of scopes) {
      const shared = this.targets.filter(target => target.scope === scope)
      // A shared credential scope must be entirely unchanged. Partial refresh
      // would make other targets silently use a replaced session.
      if (shared.some(target => this.scopeOf(target) !== scope)) continue
      try {
        const generation = this.io.generation(scope)
        for (const target of shared) target.generation = generation
        refreshed += group.length
      } catch {}
    }
    return refreshed === requested.length
  }
  private check(current: () => boolean) { if (!current() || !this.current()) throw new MailChatError('stale') }
  async lookup(plan: MailChatPlan, current: () => boolean): Promise<{ items: UnifiedMail[]; notes: string[] }> {
    this.check(current)
    const allFolders = plan.folder === 'all'
    const narrowKinds: Array<'inbox' | 'archive' | 'trash'> = plan.folder === 'all' ? [] : [plan.folder]
    const pageLimit = plan.depth === 'history' ? MAIL_CHAT_LIMITS.historyPages : 1
    const jobs: SearchJob[] = [], remote: UnifiedMail[] = []
    let failed = 0, missing = 0, gmailAll = false, budgetHit = false, pages = 0
    let folderFailures = 0, unreadableInbox = 0, droppedHeaders = 0
    let allMailAccounts = 0, ambiguousAll = false
    let seekFolders: Folder[] | undefined
    let seekDirectoryFlight: Promise<Folder[]> | undefined
    let seekDirectoryFailed = false
    const seekDirectory = async (): Promise<Folder[]> => {
      if (seekFolders) return seekFolders
      seekDirectoryFlight ||= this.io.listSeekFolders()
      try {
        const list = await seekDirectoryFlight
        this.check(current)
        seekFolders = list
        return list
      } catch (error) {
        seekDirectoryFlight = undefined
        throw error
      }
    }
    const directories = new Map<string, ExternalFolder[]>()
    let targetCursor = 0
    const verifiedSeek = new Map<string, string>()
    const cancelled = () => !current() || !this.current()
    const add = (target: Target, label: string, priority: number, extra: Omit<SearchJob, 'target' | 'label' | 'priority' | 'offset' | 'visited' | 'pages' | 'succeeded' | 'done'>) => {
      jobs.push({ target, label, priority, offset: 0, visited: new Set(), pages: 0, succeeded: 0, done: false, ...extra })
    }
    const directoryFor = async (target: Target, account: ExternalAccount): Promise<ExternalFolder[]> => {
      const cached = directories.get(account.id)
      if (cached) return cached
      const directory = await this.io.external.folders(account.id, cancelled)
      this.check(current)
      if (!Array.isArray(directory)) throw new Error('invalid directory')
      directories.set(account.id, directory)
      return directory
    }
    const resolveNarrow = async (target: Target) => {
      for (const kind of narrowKinds) {
        this.check(current)
        try {
          let folderId: string | undefined, seekFolderId: number | undefined, seekFolder: SeekFolderParam | undefined
          let label: string = MAIL_CHAT_FOLDER_LABELS[kind]
          if (target.box) {
            if (kind === 'archive') {
              const folder = selectSeekArchiveFolder(await seekDirectory())
              this.check(current)
              if (!folder) { missing++; continue }
              seekFolderId = folder.id
              label = `归档：${folder.name.trim().slice(0, 160)}`
            } else seekFolder = kind
          } else if (target.account) {
            let folder: ExternalFolder | null
            if (kind === 'inbox') folder = await this.io.external.inbox(target.account.id)
            else if (target.account.provider === 'microsoft') folder = await this.io.external.specialFolder(target.account.id, kind, cancelled)
            else {
              folder = selectMailChatExternalFolder(await directoryFor(target, target.account), kind, target.account.provider)
            }
            this.check(current)
            if (!folder) { missing++; continue }
            if (!folder.id || folder.selectable === false) throw new Error('invalid folder')
            folderId = folder.id
            label = kind === 'inbox' ? '收件箱' : kind === 'archive' ? `归档：${folder.name.trim().slice(0, 160)}` : `回收箱：${folder.name.trim().slice(0, 160)}`
            if (kind === 'archive' && folder.searchUse === 'all') { label = 'Gmail 全部邮件（含收件箱，非纯归档）'; gmailAll = true }
          } else continue
          add(target, label, kind === 'inbox' ? 0 : kind === 'archive' ? 1 : 2, { folderId, seekFolderId, seekFolder })
        } catch { this.check(current); failed++ }
      }
    }
    const resolveSeekAll = async (target: Target) => {
      let entries: MailChatSeekFolderEntry[]
      if (seekFolders) entries = planMailChatSeekFolders(seekFolders).entries
      else if (seekDirectoryFailed) entries = planMailChatSeekFolders([]).entries
      else {
        try { entries = planMailChatSeekFolders(await seekDirectory()).entries }
        catch { this.check(current); if (!seekDirectoryFailed) { seekDirectoryFailed = true; folderFailures++ } entries = planMailChatSeekFolders([]).entries }
      }
      for (const entry of entries) add(target, entry.label, entry.priority, { folderId: undefined, seekFolderId: entry.folderId, seekFolder: entry.folder })
    }
    const resolveExternalAll = async (target: Target) => {
      const account = target.account!
      let directory: ExternalFolder[]
      try { directory = await directoryFor(target, account) }
      catch { this.check(current); folderFailures++; return }
      let plan: MailChatExternalFolderPlan
      try { plan = planMailChatExternalFolders(directory, account.provider) }
      catch { this.check(current); failed++; return }
      const entries: MailChatExternalFolderEntry[] = plan.entries.slice()
      if (plan.coversAllMail) { allMailAccounts++ }
      if (plan.ambiguousAll) ambiguousAll = true
      // An All Mail role is never assumed to contain Inbox, drafts, sent mail or
      // custom folders. Always ask the explicit inbox endpoint and search every
      // directory entry; duplicate hits are preferable to a silent omission.
      try {
        const inbox = await this.io.external.inbox(account.id)
        this.check(current)
        if (!inbox.id || inbox.selectable === false) throw new Error('invalid inbox')
        if (!entries.some(entry => entry.folder.id === inbox.id)) entries.unshift({ folder: { ...inbox, name: inbox.name || 'Inbox' }, label: '收件箱', priority: 0 })
      } catch { this.check(current); unreadableInbox++; failed++ }
      for (const entry of entries) add(target, entry.label, entry.priority, { folderId: entry.folder.id })
    }
    const resolve = async () => {
      while (targetCursor < this.targets.length) {
        this.check(current)
        const target = this.targets[targetCursor++]
        try {
          if (target.box && allFolders) await resolveSeekAll(target)
          else if (target.account && allFolders) await resolveExternalAll(target)
          else await resolveNarrow(target)
        } catch {
          this.check(current)
          if (target.account) folderFailures++
          else failed++
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, this.targets.length)) }, resolve))
    this.check(current)
    // Fair first pass: every selected location/account gets one page before backfill.
    jobs.sort((a, b) => a.priority - b.priority || this.targets.indexOf(a.target) - this.targets.indexOf(b.target) || a.label.localeCompare(b.label))
    for (let round = 0; round < pageLimit; round++) {
      const active = jobs.filter(job => !job.done)
      let cursor = 0
      const worker = async () => {
        while (cursor < active.length) {
          this.check(current)
          const job = active[cursor++], target = job.target
          if (pages >= MAIL_CHAT_LIMITS.remotePages || remote.length >= MAIL_CHAT_LIMITS.remoteHeaders) { budgetHit = true; continue }
          pages++; job.pages++
          try {
            let items: UnifiedMail[]
            if (target.box) {
              const page = await this.io.listSeek({
                mailboxId: target.box.id,
                search: plan.query || undefined,
                offset: job.offset,
                ...(job.seekFolderId ? { folderId: job.seekFolderId } : job.seekFolder ? { folder: job.seekFolder } : {}),
              })
              this.check(current)
              if (page.data.some(mail => mail.mailboxId !== target.box!.id || job.seekFolderId && mail.folderId !== job.seekFolderId)) throw new Error('source mismatch')
              const ids = page.data.map(mail => String(mail.id))
              if (ids.some(id => job.visited.has(id))) throw new Error('page did not advance')
              ids.forEach(id => job.visited.add(id))
              items = page.data.map(mail => this.io.seekHeader(mail, this.input.boxes))
              job.offset += page.data.length
              const limit = page.pagination?.limit && page.pagination.limit > 0 ? page.pagination.limit : LIST_LIMIT
              job.done = !page.data.length || !(page.pagination ? job.offset < page.pagination.total : page.data.length >= limit)
            } else if (target.account && job.folderId) {
              const page = await this.io.external.list(target.account.id, { folderId: job.folderId, query: plan.query || undefined, cursor: job.cursor }, cancelled)
              this.check(current)
              if (page.items.some(mail => mail.folderId !== job.folderId || mail.accountId !== undefined && mail.accountId !== target.account!.id)) throw new Error('source mismatch')
              // Do not truncate the 150-header IMAP continuation page to the first-page size.
              items = page.items.map(mail => externalUnified(target.account!, mail))
              const next = page.nextCursor
              if (next && (next === job.cursor || job.visited.has(next))) throw new Error('cursor did not advance')
              if (next) job.visited.add(next)
              job.cursor = next; job.done = !next
            } else { job.done = true; continue }
            job.succeeded++
            const room = MAIL_CHAT_LIMITS.remoteHeaders - remote.length
            if (items.length > room) { budgetHit = true; droppedHeaders += items.length - room }
            const accepted = items.slice(0, room).filter(item => item.sourceId === target.id)
            for (const item of accepted) {
              if (target.box) verifiedSeek.set(target.id + '\u0000' + item.messageId, job.label)
              remote.push({ ...item, folderLabel: job.label })
            }
          } catch { this.check(current); failed++; job.done = true }
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, active.length) }, worker))
      this.check(current)
      if (budgetHit) break
    }
    // Narrow scopes keep the old external-cache-only rule. The all-folder scope
    // may also use Seek headers, which share one credential-wide cache scope.
    const cacheTargets = allFolders ? this.targets : this.targets.filter(target => !!target.account)
    const scopes = [...new Set(cacheTargets.map(target => target.scope))]
    let cached: UnifiedMail[] = [], cacheFailed = false
    try { cached = scopes.length ? await this.io.headers(scopes, MAIL_CHAT_LIMITS.cachedHeaders) : [] }
    catch { this.check(current); cacheFailed = true }
    this.check(current)
    const externalJobs = jobs.filter(job => !!job.target.account)
    const exactExternal = new Map<string, SearchJob>()
    for (const job of externalJobs) if (job.folderId) exactExternal.set(job.target.id + '\u0000' + job.folderId, job)
    const localLabel = (item: UnifiedMail, loaded: boolean): string | undefined => {
      const target = this.targets.find(value => value.id === item.sourceId)
      if (!target) return undefined
      if (target.box) {
        if (item.sourceKind !== 'seek' || item.mailboxId !== target.box.id || !allFolders) return undefined
        // Seek reports null for inbox, but a custom folder may also return null
        // in list responses. A folderId string alone is therefore not proof of
        // the inbox. Only a message observed in this round's exact job may carry
        // that job's folder label; otherwise the local location stays unknown.
        return verifiedSeek.get(target.id + '\u0000' + item.messageId) || (loaded ? LOADED_UNKNOWN : CACHE_UNKNOWN)
      }
      if (target.account) {
        if (item.sourceKind !== 'external' || item.accountId !== target.account.id) return undefined
        const exact = exactExternal.get(target.id + '\u0000' + item.folderId)
        if (exact) return exact.label
        // The all-folder scope legitimately includes every cached location, even
        // one the directory or page budget did not enumerate this round.
        return allFolders ? (loaded ? LOADED_UNKNOWN : CACHE_UNKNOWN) : undefined
      }
      return undefined
    }
    const localMap = new Map<string, UnifiedMail>()
    const loaded = this.input.items.map(item => ({ item, label: localLabel(item, true) })).filter((entry): entry is { item: UnifiedMail; label: string } => !!entry.label).slice(0, MAIL_CHAT_LIMITS.cachedHeaders)
    for (const { item, label } of loaded) localMap.set(item.key, { ...item, folderLabel: label })
    for (const item of cached) {
      const label = localLabel(item, false)
      if (label) localMap.set(item.key, { ...item, folderLabel: label })
    }
    const local = [...localMap.values()].sort((a, b) => (Date.parse(b.receivedAt || '') || 0) - (Date.parse(a.receivedAt || '') || 0)).slice(0, MAIL_CHAT_LIMITS.cachedHeaders)
    const searched = jobs.filter(job => job.succeeded > 0).length
    const unsearched = jobs.filter(job => job.pages === 0).length
    const unfinished = jobs.filter(job => job.succeeded > 0 && !job.done).length
    const scopeText = allFolders
      ? '已连接账户已枚举的可选文件夹（含服务商提供的收件箱、已发送、归档、回收箱和垃圾邮件）'
      : MAIL_CHAT_FOLDER_LABELS[plan.folder]
    const notes: string[] = [
      `范围：${scopeText}；已捕获 ${this.targets.length} 个账户、规划 ${jobs.length} 个查询位置；实际查询 ${searched} 个位置、${pages} 页，采用 ${remote.length} 封服务端邮件头；每个位置最多 ${pageLimit} 页，总预算 ${MAIL_CHAT_LIMITS.remotePages} 页/${MAIL_CHAT_LIMITS.remoteHeaders} 封；不是全邮箱穷尽搜索。`,
      `未查询 ${unsearched} 个位置${droppedHeaders ? `，另有 ${droppedHeaders} 封服务端结果未采用` : ''}；未查询、空页或截断都不代表邮件不存在。`,
      scopes.length
        ? `另尽力读取最多 ${MAIL_CHAT_LIMITS.cachedHeaders} 封本地邮件头缓存（${cached.length} 封同范围可用），本次采用 ${local.length} 封。`
        : '未读取本地邮件头缓存（无可用外部位置）。',
    ]
    if (allMailAccounts) notes.push(`${allMailAccounts} 个账户含“全部邮件”目录；它与标签/自定义目录可能返回重复邮件，本次仍逐目录检索以防漏扫，不能把重复条目当成多封不同邮件。`)
    if (ambiguousAll) notes.push('存在多个“全部邮件”角色，未猜测其一，改为逐目录查询。')
    if (unfinished) notes.push(`${unfinished} 个已查询位置仍有更多历史或未扫描页；本次页数有限，不能认定这些位置没有该邮件。`)
    if (budgetHit) notes.push('已达到本次总检索预算，部分位置未继续向前翻页；可选择单一邮件范围（收件箱/归档/回收箱）或在原生文件夹搜索后重试。')
    if (missing) notes.push(`${missing} 个账户位置没有可确认的归档或回收箱，本次未查询；不会创建文件夹。`)
    if (gmailAll) notes.push('Gmail 归档通过「全部邮件」查找，可能同时出现收件箱中的邮件；不能据此断言邮件已归档，同一邮件也可能跨位置重复。')
    if (folderFailures || unreadableInbox) notes.push(`${folderFailures} 个账户的文件夹目录未能完整读取${unreadableInbox ? `，${unreadableInbox} 个收件箱未能确认` : ''}；对应位置未覆盖，结果可能不完整。`)
    if (this.omitted) notes.push(`本次最多查询 ${MAIL_CHAT_LIMITS.accounts} 个账户，另有 ${this.omitted} 个账户本次完全未查询；不能据此判断这些账户没有邮件。`)
    if (failed || this.unavailable) notes.push(`${this.unavailable} 个账户不可用，${failed} 个位置未能完成检索，结果可能不完整。`)
    if (cacheFailed) notes.push('本地邮件头缓存请求未完成，本次仅使用服务端及已加载的同范围资料。')
    else if (scopes.length && !cached.length) notes.push('本地缓存未返回可用邮件头；缓存关闭或不可用时也可能返回空，不能据此认定没有本地邮件。')
    if (this.targets.some(target => target.account?.provider === 'microsoft') && plan.query) notes.push('微软账户的匹配由 Graph 服务端搜索与本地摘要共同产生；服务端未返回的正文匹配无法在本地补足。')
    if (allFolders && this.targets.some(target => !!target.box)) notes.push('Seek API 未定义独立草稿、服务端 archived/snoozed 状态的查询范围，这些未定义范围不视为已覆盖；自定义“归档”文件夹按真实目录检索。')
    if (!this.targets.length) notes.push('没有可查询的邮箱，请先连接账户并在收件箱完成同步。')
    return { items: mergeMailChatHits(local, remote, plan), notes }
  }
  async read(item: UnifiedMail, current: () => boolean): Promise<string> {
    return (await this.readFull(item, current)).plainText
  }
  async readFull(item: UnifiedMail, current: () => boolean, force = false): Promise<MailChatReaderContent> {
    this.check(current)
    const target = this.targets.find(value => value.id === item.sourceId)
    if (!target) throw new MailChatError('stale')
    if (target.box) {
      const id = Number(item.messageId)
      if (item.sourceKind !== 'seek' || !Number.isSafeInteger(id) || id <= 0 || item.mailboxId !== target.box.id) throw new MailChatError('stale')
      // A reference key binds source + location + message. A forged or moved
      // reference must not open another mailbox/folder identity.
      if (item.key !== unifiedKey(target.id, item.folderId, item.messageId)) throw new MailChatError('stale')
      const mail = await this.io.readSeek(id, force)
      this.check(current)
      const freshFolder = mail.folderId == null ? 'inbox' : String(mail.folderId)
      if (mail.id !== id || mail.mailboxId !== target.box.id || freshFolder !== item.folderId || unifiedKey(target.id, freshFolder, String(mail.id)) !== item.key) throw new MailChatError('stale')
      const receivedAt = mail.receivedAt || mail.createdAt
      return { mail: { ...mail, receivedAt }, plainText: plainBody(mail), renderContext: { scope: target.scope, generation: target.generation, id: String(id), meta: { receivedAt, isRead: mail.isRead, isFlagged: mail.isFlagged } } }
    }
    if (item.sourceKind !== 'external' || !target.account || item.accountId !== target.account.id || !item.folderId || !item.messageId) throw new MailChatError('stale')
    const mail = await this.io.external.getForReader(target.account.id, item.folderId, item.messageId, force, 'interactive', () => !current() || !this.current())
    this.check(current)
    if (mail.accountId !== target.account.id || mail.id !== item.messageId || mail.folderId !== item.folderId) throw new MailChatError('stale')
    return { mail, plainText: plainBody(mail), inlineImages: inlineImageDataUris(mail.attachments), renderContext: { scope: target.scope, generation: target.generation, id: externalCacheId(item.folderId, item.messageId), meta: { receivedAt: mail.receivedAt, isRead: mail.isRead, isFlagged: mail.isFlagged } } }
  }
}
