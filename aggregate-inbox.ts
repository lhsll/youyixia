import { Mail, Mailbox, listMails, SeekMailError, getKey, LIST_LIMIT } from './api'
import { seekCacheScope, cacheHeaders, cacheGeneration } from './mail-cache-bridge'
import { mailReadScheduler } from './mail-read-scheduler'
import { checkSyncCancelled } from './mail-sync-protocol'
import { ExternalAccount, ExternalFolder, ExternalMessage, externalMessageSummary, EXTERNAL_PAGE_SIZE } from './external-types'
import { externalAccountStore } from './external-store'
import { externalMailService } from './external-service'
import { getMailboxName } from './mailbox-labels'
import { classifySourceFailure } from './mail-source-retry'
import type { SourceFailureInfo } from './mail-source-retry'
import type { MailNotificationObservation } from './mail-notifications'

export type InboxMode = 'all' | 'unread' | 'starred'
export type UnifiedSourceKind = 'seek' | 'external'
export type UnifiedMail = {
  // A stable, composite identity. Provider message IDs are never globally unique.
  key: string
  sourceId: string
  sourceKind: UnifiedSourceKind
  provider: string
  accountId?: string
  accountLabel: string
  mailboxId?: number
  folderId: string
  /** Optional read-only location label, never an account or message identity. */
  folderLabel?: string
  messageId: string
  receivedAt?: string
  isRead: boolean
  isFlagged: boolean
  subject: string
  fromName?: string
  fromAddress: string
  snippet: string
  seekMail?: Mail
  externalMail?: ExternalMessage
}

export interface AggregatePage<T> { items: T[]; nextCursor?: string | number | null; removedKeys?: string[] }
export interface AggregateSource {
  id: string
  kind: UnifiedSourceKind
  provider: string
  accountLabel: string
  cacheScope?: () => string
  fetch: (cursor?: string | number, isCancelled?: () => boolean) => Promise<AggregatePage<UnifiedMail>>
}
export interface AggregateSourceError extends SourceFailureInfo { sourceId: string; accountLabel: string }
export interface AggregateLoadResult { items: UnifiedMail[]; removedKeys?: string[]; hasMore: boolean; errors: AggregateSourceError[] }
/** Progressive delivery: the same merge result plus the sources still fetching. */
export interface AggregateProgress extends AggregateLoadResult { syncing: Array<{ sourceId: string; accountLabel: string }> }
/** Directed retry result: only these sources were actually re-read. */
export interface AggregateRetryResult extends AggregateLoadResult { attempted: string[] }
interface SourceState { source: AggregateSource; buffer: UnifiedMail[]; cursor?: string | number; exhausted: boolean; fetching: boolean; failure?: AggregateSourceError }

export function unifiedKey(sourceId: string, folderId: string, messageId: string): string {
  return `${sourceId.length}:${sourceId}|${folderId.length}:${folderId}|${messageId.length}:${messageId}`
}
function sortTime(mail: UnifiedMail): number {
  const time = mail.receivedAt ? new Date(mail.receivedAt).getTime() : 0
  return Number.isFinite(time) ? time : 0
}
function compare(a: UnifiedMail, b: UnifiedMail): number {
  const delta = sortTime(b) - sortTime(a)
  return delta || a.key.localeCompare(b.key)
}
function include(mail: UnifiedMail, mode: InboxMode): boolean {
  return mode === 'all' || (mode === 'unread' ? !mail.isRead : mail.isFlagged)
}

/**
 * Incremental k-way merge: retain only each source's current page and request
 * another page only when its buffer is exhausted. Per-source cursors never mix.
 * A failed source is reported as partial failure, not silently treated as empty.
 */
export class AggregateInboxEngine {
  private readonly states: SourceState[]
  private readonly emitted = new Set<string>()
  private busy = false
  private disposed = false
  dispose() { this.disposed = true }
  constructor(sources: AggregateSource[], private readonly mode: InboxMode = 'all', private readonly pageSize = 20) {
    this.states = sources.map(source => ({ source, buffer: [], exhausted: false, fetching: false }))
  }
  async loadPage(onProgress?: (progress: AggregateProgress) => void): Promise<AggregateLoadResult> {
    if (this.busy) return { items: [], hasMore: this.hasMore(), errors: this.errors() }
    if(this.disposed)return {items:[],hasMore:false,errors:[]}
    this.busy = true
    const output: UnifiedMail[] = []
    const removedKeys = new Set<string>()
    const emit = () => {
      if (!onProgress || this.disposed) return
      // A provisional frame must not consume or mark any buffered message. It is
      // only a sorted preview of output + every current buffer, so the later
      // k-way pump still sees newer messages from a slow source.
      try { onProgress({ items: this.snapshot(output, removedKeys), removedKeys: [...removedKeys], hasMore: this.hasMore(), errors: this.errors(), syncing: this.syncing() }) } catch {}
    }
    try {
      // Continue until we have a full visible page or every source is exhausted.
      // Filtered-out messages still advance only their own source cursor.
      let safety = 0
      while (output.length < this.pageSize && safety++ < this.pageSize * Math.max(2, this.states.length + 1)) {
        const needFetch = this.states.filter(s => !s.failure && !s.exhausted && s.buffer.length === 0)
        if (needFetch.length) {
          for (const state of needFetch) state.fetching = true
          // Announce outstanding sources before the first byte arrives, so a fast
          // provider can paint while a slow one is still shown as syncing.
          emit()
          let nextIndex = 0
          const worker = async () => {
            while (nextIndex < needFetch.length) {
              const state = needFetch[nextIndex++]
              try {
                const previousCursor=state.cursor
                const page = await state.source.fetch(state.cursor,()=>this.disposed)
                if(this.disposed)return
                for(const key of page.removedKeys||[])removedKeys.add(key)
                if (!page || !Array.isArray(page.items)) throw new Error('列表格式无效')
                const pageKeys = new Set<string>()
                const unique = page.items.filter(item => item.key && !this.emitted.has(item.key) && !pageKeys.has(item.key) && (pageKeys.add(item.key), true))
                state.buffer = unique.sort(compare)
                state.cursor = page.nextCursor == null ? undefined : page.nextCursor
                state.exhausted = page.nextCursor === undefined || page.nextCursor === null
                if (!state.exhausted && page.nextCursor === previousCursor) throw new Error('分页没有前进')
              } catch (error) {
                state.failure = this.failureFor(state.source, error)
                state.buffer = []
              } finally { state.fetching = false }
              // Preview only. Pumping here would fill the page with the fast source
              // and hide a newer message that the slow source is about to deliver.
              emit()
            }
          }
          await Promise.all(Array.from({ length: Math.min(3, needFetch.length) }, () => worker()))
        }
        // Only after every source in this round has resolved do we take the
        // original global newest-first cut and advance the per-source cursors.
        this.pump(output, removedKeys)
        emit()
        if (output.length >= this.pageSize) break
        if (!this.states.some(s => s.buffer.length || (!s.exhausted && !s.failure))) break
      }
      return { items: output.filter(item=>!removedKeys.has(item.key)), removedKeys:[...removedKeys], hasMore: this.hasMore(), errors: this.errors() }
    } finally { this.busy = false; for (const state of this.states) state.fetching = false }
  }
  /**
   * Re-read only sources that currently carry a retryable failure. Cursors,
   * buffers and emitted keys stay on the same engine instance, so a source that
   * failed after advancing keeps its exact next cursor and cannot skip a page.
   * A busy/disposed engine returns null: the caller must treat it as not attempted.
   */
  async retryFailed(sourceIds?: Iterable<string>, onProgress?: (progress: AggregateProgress) => void): Promise<AggregateRetryResult | null> {
    if (this.busy || this.disposed) return null
    const wanted = sourceIds ? new Set(sourceIds) : undefined
    const targets = this.states.filter(state => state.failure?.retryable && (!wanted || wanted.has(state.source.id)))
    if (!targets.length) return { items: [], hasMore: this.hasMore(), errors: this.errors(), attempted: [] }
    this.busy = true
    const output: UnifiedMail[] = []
    const removedKeys = new Set<string>()
    const emit = () => {
      if (!onProgress || this.disposed) return
      try { onProgress({ items: this.snapshot(output, removedKeys), removedKeys: [...removedKeys], hasMore: this.hasMore(), errors: this.errors(), syncing: this.syncing() }) } catch {}
    }
    try {
      for (const state of targets) state.fetching = true
      emit()
      let nextIndex = 0
      const worker = async () => {
        while (nextIndex < targets.length) {
          const state = targets[nextIndex++]
          try {
            const previousCursor = state.cursor
            const page = await state.source.fetch(state.cursor, () => this.disposed)
            if (this.disposed) return
            if (!page || !Array.isArray(page.items)) throw new Error('列表格式无效')
            const pageKeys = new Set<string>()
            const unique = page.items.filter(item => item.key && !this.emitted.has(item.key) && !pageKeys.has(item.key) && (pageKeys.add(item.key), true))
            const nextCursor = page.nextCursor == null ? undefined : page.nextCursor
            const exhausted = page.nextCursor === undefined || page.nextCursor === null
            // Validate before committing anything. A page that claims no progress
            // must fail without moving or exhausting the source or deleting rows.
            if (!exhausted && nextCursor === previousCursor) throw new Error('分页没有前进')
            for (const key of page.removedKeys || []) removedKeys.add(key)
            state.buffer = unique.sort(compare)
            state.cursor = nextCursor
            state.exhausted = exhausted
            state.failure = undefined
          } catch (error) {
            // Cursor and exhausted flag stay exactly as they were before this attempt.
            state.failure = this.failureFor(state.source, error)
            state.buffer = []
          } finally { state.fetching = false }
          emit()
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, targets.length) }, () => worker()))
      if (this.disposed) return null
      // Drain every buffer, not only retried ones, so the global newest-first cut
      // still holds. Healthy sources are never re-fetched by this method.
      this.pump(output, removedKeys)
      emit()
      return { items: output.filter(item => !removedKeys.has(item.key)), removedKeys: [...removedKeys], hasMore: this.hasMore(), errors: this.errors(), attempted: targets.map(state => state.source.id) }
    } finally { this.busy = false; for (const state of this.states) state.fetching = false }
  }
  private snapshot(output: UnifiedMail[], removedKeys: Set<string>): UnifiedMail[] {
    const seen = new Set<string>()
    const items: UnifiedMail[] = []
    const consider = (item: UnifiedMail) => {
      if (!include(item, this.mode) || removedKeys.has(item.key) || seen.has(item.key)) return
      seen.add(item.key); items.push(item)
    }
    for (const item of output) consider(item)
    for (const state of this.states) for (const item of state.buffer) consider(item)
    return items.sort(compare).slice(0, this.pageSize)
  }
  private pump(output: UnifiedMail[], removedKeys: Set<string>) {
    while (output.length < this.pageSize) {
      const candidates = this.states.filter(s => s.buffer.length).sort((a, b) => compare(a.buffer[0], b.buffer[0]))
      if (!candidates.length) return
      const selected = candidates[0].buffer.shift()!
      this.emitted.add(selected.key)
      if (include(selected, this.mode) && !removedKeys.has(selected.key)) output.push(selected)
    }
  }
  private hasMore() { return this.states.some(s => s.buffer.length || (!s.exhausted && !s.failure)) }
  private syncing() { return this.states.filter(s => s.fetching).map(s => ({ sourceId: s.source.id, accountLabel: s.source.accountLabel })) }
  private errors(): AggregateSourceError[] { return this.states.filter(s => s.failure).map(s => ({ ...s.failure! })) }
  private failureFor(source: AggregateSource, error: unknown): AggregateSourceError {
    const classified = classifySourceFailure(error)
    return { sourceId: source.id, accountLabel: source.accountLabel, ...classified }
  }
}

export function seekUnified(mail: Mail, boxes: Mailbox[]): UnifiedMail {
  const box = boxes.find(item => item.id === mail.mailboxId)
  const sourceId = `seek:${mail.mailboxId}`
  const folderId = mail.folderId == null ? 'inbox' : String(mail.folderId)
  const messageId = String(mail.id)
  const label = box ? getMailboxName(box) : ''
  return {
    key: unifiedKey(sourceId, folderId, messageId), sourceId, sourceKind: 'seek', provider: 'Seek Mail',
    accountLabel: label && box ? `${label} · ${box.address}` : box?.address || 'Seek Mail', mailboxId: mail.mailboxId,
    folderId, messageId, receivedAt: mail.receivedAt || mail.createdAt, isRead: mail.isRead === true, isFlagged: mail.isFlagged === true,
    subject: mail.subject || '', fromName: mail.fromName, fromAddress: mail.fromAddress || '', snippet: '',
    // The aggregate list retains only headers; the full message is reloaded on demand.
    seekMail: { ...mail, bodyText: undefined, bodyHtml: undefined },
  }
}
export function externalUnified(account: ExternalAccount, mail: ExternalMessage): UnifiedMail {
  if(mail.accountId!==undefined&&mail.accountId!==account.id)throw new Error('邮件来源账户不匹配。')
  const summary = externalMessageSummary({...mail,accountId:account.id})
  const sourceId = `external:${account.id}`
  return {
    key: unifiedKey(sourceId, summary.folderId, summary.id), sourceId, sourceKind: 'external', provider: account.provider,
    accountId: account.id, accountLabel: account.name || account.address, folderId: summary.folderId, messageId: summary.id,
    receivedAt: summary.receivedAt, isRead: summary.isRead, isFlagged: summary.isFlagged, subject: summary.subject,
    fromName: summary.fromName, fromAddress: summary.fromAddress, snippet: summary.snippet || '', externalMail: summary,
  }
}

export function buildAggregateSources(boxes: Mailbox[], externalAccounts: ExternalAccount[], onFreshInboxPage?: (page: MailNotificationObservation) => void): AggregateSource[] {
  const sources: AggregateSource[] = []
  for (const box of boxes) {
    const label = getMailboxName(box)
    sources.push({
      id: `seek:${box.id}`, kind: 'seek', provider: 'seek', accountLabel: label ? `${label} · ${box.address}` : box.address,
      cacheScope:()=>seekCacheScope(getKey()),
      fetch: async (cursor,isCancelled) => {
        const offset = typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0
        const credential=getKey(),scope=seekCacheScope(credential),token=cacheGeneration(scope)
        checkSyncCancelled(isCancelled)
        const page = await mailReadScheduler.run('seek',async()=>{checkSyncCancelled(isCancelled);return listMails({ mailboxId: box.id, offset })},offset>0)
        checkSyncCancelled(isCancelled)
        if(getKey()!==credential||token!==cacheGeneration(scope))throw new SeekMailError('账户或邮件状态已变化，请刷新。','auth')
        if (page.data.some(mail => mail.mailboxId !== box.id)) throw new SeekMailError('邮件来源邮箱与当前账户不匹配，已停止显示。', 'unknown')
        const next = offset + page.data.length
        const pageLimit = page.pagination && page.pagination.limit > 0 ? page.pagination.limit : LIST_LIMIT
        const more = page.data.length > 0 && (page.pagination ? next < page.pagination.total : page.data.length === pageLimit)
        const items=page.data.map(mail=>seekUnified(mail,boxes))
        await cacheHeaders(scope,items.map(item=>({id:item.messageId,header:item})),token)
        // Observe raw server first pages before aggregate ranking/filtering; never backfill.
        // No notification IO is awaited and failures cannot fail mailbox synchronization.
        if (cursor === undefined && onFreshInboxPage) { try { onFreshInboxPage({ sourceId: `seek:${box.id}`, scope, items, current: () => !isCancelled?.() && getKey() === credential && cacheGeneration(scope) === token }) } catch {} }
        return { items, nextCursor: more ? next : undefined }
      },
    })
  }
  for (const account of externalAccounts) {
    let inbox: ExternalFolder | undefined
    sources.push({
      id: `external:${account.id}`, kind: 'external', provider: account.provider, accountLabel: account.name || account.address,
      cacheScope:()=>externalMailService.cacheScope(account.id),
      fetch: async (cursor,isCancelled) => {
        const scope = onFreshInboxPage && cursor === undefined ? externalMailService.cacheScope(account.id) : '', generation = scope ? cacheGeneration(scope) : ''
        if (!inbox) inbox = await externalMailService.inbox(account.id)
        const page = await externalMailService.syncHeaders(account.id, { folderId: inbox.id, cursor: typeof cursor === 'string' ? cursor : undefined,isCancelled },mail=>externalUnified(account,mail))
        const items = page.items.map(mail => externalUnified(account, mail))
        if (cursor === undefined && onFreshInboxPage) { try { onFreshInboxPage({ sourceId: `external:${account.id}`, scope, items, current: () => !isCancelled?.() && externalMailService.cacheScope(account.id) === scope && cacheGeneration(scope) === generation }) } catch {} }
        return { items, nextCursor: page.nextCursor,removedKeys:'removedKeys' in page?page.removedKeys as string[]:undefined }
      },
    })
  }
  return sources
}

/** Load accounts lazily in the view so errors can be presented without losing other sources. */
export function listAggregateExternalAccounts(): ExternalAccount[] { return externalAccountStore.list() }
export const aggregateExternalPageSize = EXTERNAL_PAGE_SIZE
