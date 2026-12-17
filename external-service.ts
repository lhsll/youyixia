import { AcceptedMessage, ExternalAccount, ExternalAdapter, ExternalAttachment, ExternalDraft, ExternalFolder, ExternalMailError, ExternalMessage, ListExternalOptions, ProviderSession, EXTERNAL_MAIL_LIMIT } from './external-types'
import { ExternalAccountStore, externalAccountStore } from './external-store'
import { imapAdapter } from './external-imap'
import { microsoftAdapter } from './external-microsoft'
import { opaqueId, validateDraft } from './external-validation'
import { mailReadScheduler } from './mail-read-scheduler'
import type { MailReadPriority } from './mail-read-scheduler'
import { cachedValue, cacheValue, cachedUnifiedHeader, cachedExternalHeaderIds, cacheHeaders, cacheExternalBody, cacheGeneration, externalCacheId, externalAttachmentCacheId, invalidateLocalScope, applyExternalCacheRemovals } from './mail-cache-bridge'
import { unifiedKey } from './aggregate-inbox'
import type { UnifiedMail } from './aggregate-inbox'
import { checkSyncCancelled } from './mail-sync-protocol'
import { withImapReadRetry } from './mail-network-retry'
import type { ImapReadRetryOptions } from './mail-network-retry'
import { JUNK_SCAN_INTERVAL_MS, JUNK_HEADER_LIMIT, JUNK_BODY_LIMIT, junkFolder, recentJunkHeader, mayContainJunkCode, junkCodeSummary } from './mail-junk-scan'

// QQ, Gmail and generic IMAP all address the canonical INBOX regardless of its
// display name. base64url('INBOX') === 'SU5CT1g', matching external-imap folderId().
const CANONICAL_IMAP_INBOX_ID = 'imap:SU5CT1g'

export class ExternalMailService {
  private readerFlights = new Map<string,Promise<ExternalMessage>>()
  private readerVersions = new Map<string,symbol>()
  private junkScans = new Map<string, { at: number; generation: string; items: ExternalMessage[] }>()
  private junkFlights = new Map<string, { done: Promise<void>; finish: () => void }>()
  constructor(private store: ExternalAccountStore, private adapters: { imap: ExternalAdapter; microsoft: ExternalAdapter }) {}
  private context(accountId: string): { session: ProviderSession; adapter: ExternalAdapter } {
    const session = this.store.session(accountId)
    this.store.assertCurrent(session)
    return { session, adapter: session.account.provider === 'microsoft' ? this.adapters.microsoft : this.adapters.imap }
  }
  private async run<T>(accountId: string, action: (adapter: ExternalAdapter, session: ProviderSession) => Promise<T>, readRetry?: ImapReadRetryOptions, priority: MailReadPriority = 'page'): Promise<T> {
    const { session, adapter } = this.context(accountId)
    const retryScope = readRetry && session.account.provider !== 'microsoft' ? this.store.cacheScope(session) : undefined
    const retryGeneration = retryScope ? cacheGeneration(retryScope) : undefined
    try {
      const result = await mailReadScheduler.run(accountId, async () => {
        const invoke = async () => { this.store.assertCurrent(session); checkSyncCancelled(readRetry?.isCancelled); return action(adapter, session) }
        // Opt in only at read call sites. Never replay flags/moves/send or Graph.
        return readRetry && session.account.provider !== 'microsoft'
          ? withImapReadRetry(invoke, {
            ...readRetry,
            assertCurrent: () => this.store.assertCurrent(session),
            onAttempt: attempt => {
              // A failed read may not acquire a fresh cache generation and
              // repopulate data after clear/invalidate during its backoff.
              // Check only before retries: a successful sync may legitimately
              // invalidate its own tombstones/reset while committing a page.
              if (attempt > 1 && retryScope && cacheGeneration(retryScope) !== retryGeneration) throw new ExternalMailError('cancelled', '邮件状态已变化，本次自动重试已停止。')
              readRetry.onAttempt?.(attempt)
            },
          })
          : invoke()
      }, priority)
      this.store.assertCurrent(session)
      return result
    } catch (error) { if (error instanceof ExternalMailError) throw error; throw new ExternalMailError('network', '连接中断或服务暂时不可用，请稍后重试。') }
  }
  /** Adapters supply provider IDs; only the service may bind them to a local account. */
  private bindMessage(session: ProviderSession, mail: ExternalMessage, folderId: string, id?: string): ExternalMessage {
    this.store.assertCurrent(session)
    if (!mail || mail.folderId !== folderId || (id !== undefined && mail.id !== id) || (mail.accountId !== undefined && mail.accountId !== session.account.id)) throw new ExternalMailError('protocol', '邮件来源与当前账户或文件夹不匹配，已停止读取。')
    opaqueId(mail.id)
    return { ...mail, accountId: session.account.id }
  }
  cacheScope(accountId: string): string { const {session}=this.context(accountId);return this.store.cacheScope(session) }
  async syncHeaders(accountId:string, options:{folderId:string;cursor?:string;isCancelled?:()=>boolean}, toHeader:(mail:ExternalMessage)=>UnifiedMail) {
    opaqueId(options.folderId)
    return this.run(accountId,async(adapter,session)=>{
      if(!adapter.sync){const page=await adapter.list(session,options);return {...page,items:page.items.map(mail=>this.bindMessage(session,mail,options.folderId))}}
      const scope=this.store.cacheScope(session)
      let token=cacheGeneration(scope)
      const state=await cachedValue<{checkpoint?:string;cursor?:string}>(scope,'sync:'+options.folderId,'checkpoint')
      // An explicit cursor is backfill. A fresh IMAP refresh must start at the
      // current newest window/delta, not silently resume yesterday's history.
      // Graph delta tokens are opaque snapshot chains and must still resume.
      const cursor=options.cursor||(session.account.provider==='microsoft'?state?.cursor:undefined)
      // Ordinary delta/continuation reads need no local inventory at all. Only
      // the adapter's infrequent full reconciliation asks for lightweight IDs.
      let known:string[]|undefined
      const loadKnownIds=async()=>{checkSyncCancelled(options.isCancelled);this.store.assertCurrent(session);if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，本次同步已停止。');if(!known)known=await cachedExternalHeaderIds(scope,options.folderId);return known}
      checkSyncCancelled(options.isCancelled);this.store.assertCurrent(session)
      const rawPage=await adapter.sync(session,{...options,checkpoint:state?.checkpoint,cursor,loadKnownIds:cursor?undefined:loadKnownIds})
      const page={...rawPage,items:rawPage.items.map(mail=>this.bindMessage(session,mail,options.folderId))}
      checkSyncCancelled(options.isCancelled);this.store.assertCurrent(session)
      if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，本次同步已停止。')
      let committed=true
      if(page.reset)known=await loadKnownIds()
      checkSyncCancelled(options.isCancelled);this.store.assertCurrent(session)
      if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，本次同步已停止。')
      // Graph message content may change under the same opaque ID. Drop its old
      // body/attachments before persisting the delta header; IMAP UIDs are immutable.
      const invalidateIds=[...(page.removedIds||[]),...(session.account.provider==='microsoft'?page.items.map(mail=>mail.id):[])]
      if(page.reset||invalidateIds.length){const cleanup=applyExternalCacheRemovals(scope,options.folderId,invalidateIds,!!page.reset);token=cacheGeneration(scope);committed=await cleanup}
      for(const mail of page.items)if(mail.folderId!==options.folderId)throw new ExternalMailError('protocol','增量邮件来源文件夹不匹配。')
      committed=(await cacheHeaders(scope,page.items.map(mail=>({id:externalCacheId(mail.folderId,mail.id),header:toHeader(mail)})),token))&&committed
      checkSyncCancelled(options.isCancelled);this.store.assertCurrent(session)
      if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，本次同步已停止。')
      if(committed)await cacheValue(scope,'sync:'+options.folderId,'checkpoint',{checkpoint:page.checkpoint||(!page.reset?state?.checkpoint:undefined),cursor:page.nextCursor},{},token)
      checkSyncCancelled(options.isCancelled);this.store.assertCurrent(session)
      if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，本次同步已停止。')
      const removed=page.reset?known||[]:page.removedIds||[]
      return {...page,removedKeys:removed.filter(id=>!page.items.some(mail=>mail.id===id)).map(id=>unifiedKey('external:'+accountId,options.folderId,id))}
    }, { isCancelled: options.isCancelled }, options.cursor?'backfill':'page')
  }
  async getForReader(accountId:string,folderId:string,id:string,force=false,priority:MailReadPriority='interactive',isCancelled?:()=>boolean):Promise<ExternalMessage>{
    checkSyncCancelled(isCancelled)
    opaqueId(folderId);opaqueId(id)
    const {session}=this.context(accountId);const scope=this.store.cacheScope(session),token=cacheGeneration(scope),cid=externalCacheId(folderId,id)
    // A foreground open must not inherit the cancellation of an idle prefetch.
    const key=JSON.stringify([scope,folderId,id,token,force,priority==='backfill'?'prefetch':'reader'])
    if(!force){
      const stored=await cachedValue<ExternalMessage>(scope,cid,'body')
      this.store.assertCurrent(session)
      if(stored&&stored.accountId===accountId&&stored.id===id&&stored.folderId===folderId&&token===cacheGeneration(scope)){
        const candidate=await cachedUnifiedHeader(scope,cid)
        const header=candidate?.accountId===accountId&&candidate.folderId===folderId&&candidate.messageId===id?candidate:undefined
        this.store.assertCurrent(session)
        if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，请重新打开。')
        checkSyncCancelled(isCancelled)
        return header?{...stored,isRead:header.isRead,isFlagged:header.isFlagged}:stored
      }
    }
    const current=this.readerFlights.get(key);if(current)return current
    if(priority==='backfill'){
      const foreground=this.readerFlights.get(JSON.stringify([scope,folderId,id,token,true,'reader']))||this.readerFlights.get(JSON.stringify([scope,folderId,id,token,false,'reader']))
      if(foreground){const mail=await foreground;checkSyncCancelled(isCancelled);return mail}
    }
    const messageKey=JSON.stringify([scope,folderId,id,token]),version=Symbol('reader')
    // A foreground/forced read supersedes an older idle prefetch. Keep flights
    // separate for cancellation, but never let a late Graph body overwrite it.
    this.readerVersions.set(messageKey,version)
    const isCurrent=()=>this.readerVersions.get(messageKey)===version&&token===cacheGeneration(scope)&&!isCancelled?.()
    const check=()=>{checkSyncCancelled(isCancelled);this.store.assertCurrent(session);if(!isCurrent())throw new ExternalMailError('cancelled','邮件状态已变化，请重新打开。')}
    const flight=(async()=>{const mail=await this.run(accountId,async(adapter,current)=>this.bindMessage(current,await adapter.get(current,folderId,id),folderId,id),{isCancelled},priority);check();await cacheExternalBody(scope,mail,token,isCurrent);check();return mail})()
    this.readerFlights.set(key,flight)
    try{return await flight}finally{if(this.readerFlights.get(key)===flight)this.readerFlights.delete(key);if(this.readerVersions.get(messageKey)===version)this.readerVersions.delete(messageKey)}
  }
  async prefetchForReader(accountId:string,folderId:string,id:string,isCancelled?:()=>boolean):Promise<void>{
    checkSyncCancelled(isCancelled)
    // Uses the same identity/generation guards, with its own cancellable flight.
    await this.getForReader(accountId,folderId,id,false,'backfill',isCancelled)
  }
  /** At most one small read-only Junk inspection per credential scope per two minutes.
   * Results are in-memory summaries only: no raw OTP, bodies, new cache cursor,
   * remote flags, moves, links, notifications or clipboard side effects. */
  async scanJunkCodes(accountId: string, options: { isCancelled?: () => boolean } = {}): Promise<ExternalMessage[]> {
    const { session } = this.context(accountId)
    const scope = this.store.cacheScope(session), generation = cacheGeneration(scope)
    const check = () => {
      checkSyncCancelled(options.isCancelled); this.store.assertCurrent(session)
      if (generation !== cacheGeneration(scope)) throw new ExternalMailError('cancelled', '邮件状态已变化，垃圾邮件巡检已停止。')
    }
    check()
    const now = Date.now(), previous = this.junkScans.get(scope)
    if (previous && previous.generation === generation && now >= previous.at && now - previous.at < JUNK_SCAN_INTERVAL_MS) {
      // Never keep serving an expired code candidate just because the throttle
      // window is still open. Prune the in-memory summaries as well.
      const recent = previous.items.filter(mail => recentJunkHeader(mail, now))
      if (recent.length !== previous.items.length) previous.items = recent
      return recent.map(mail => ({ ...mail }))
    }
    // Wait for the old read to release its scope, then re-check this caller's
    // cancellation/identity. Busy is not an empty result, and a cancelled first
    // caller must not cancel a newer foreground round or erase existing rows.
    const previousFlight = this.junkFlights.get(scope)
    if (previousFlight) { await previousFlight.done; check(); return this.scanJunkCodes(accountId, options) }
    let finish!: () => void
    const flight = { done: new Promise<void>(resolve => { finish = resolve }), finish: () => finish() }
    this.junkFlights.set(scope, flight)
    try {
      const items = await this.run(accountId, async (adapter, current) => {
        check()
        const folder = adapter.junk ? await adapter.junk(current) : junkFolder((await adapter.folders(current)).filter(item => item.selectable !== false)); check()
        if (!folder || folder.selectable === false) return []
        opaqueId(folder.id)
        // IMAP sync's first window is sequence-bounded. Graph list is already a
        // newest-first, 20-header page; do not follow its delta/next links here.
        const page = current.account.provider !== 'microsoft' && adapter.sync
          ? await adapter.sync(current, { folderId: folder.id, isCancelled: options.isCancelled })
          : await adapter.list(current, { folderId: folder.id })
        check()
        if (!page || !Array.isArray(page.items) || page.items.length > JUNK_HEADER_LIMIT) throw new ExternalMailError('protocol', '垃圾邮件巡检返回了超出范围的邮件头。')
        const seen = new Set<string>()
        const candidates = page.items.map(mail => this.bindMessage(current, mail, folder.id)).filter(mail => {
          if (seen.has(mail.id)) return false
          seen.add(mail.id)
          return recentJunkHeader(mail, Date.now()) && mayContainJunkCode(mail)
        }).sort((a, b) => Date.parse(b.receivedAt!) - Date.parse(a.receivedAt!)).slice(0, JUNK_BODY_LIMIT)
        const found: ExternalMessage[] = []
        // No safe small-text reader means skip, never fall back to a full MIME.
        if (!adapter.getForJunk) return found
        for (const header of candidates) {
          check()
          let raw: ExternalMessage | null
          try { raw = await adapter.getForJunk(current, folder.id, header.id) }
          catch (error) {
            check()
            // One oversized spam message must not suppress other candidates.
            // Auth/cancellation/identity/protocol failures still abort the round.
            if (error instanceof ExternalMailError && error.code === 'too-large') continue
            throw error
          }
          check()
          if (!raw) continue
          const mail = this.bindMessage(current, raw, folder.id, header.id)
          const summary = junkCodeSummary(mail, current.account.address, Date.now())
          if (summary) found.push(summary)
        }
        return found
      }, undefined, 'backfill')
      check()
      this.junkScans.delete(scope)
      this.junkScans.set(scope, { at: Date.now(), generation, items })
      // Do not retain removed/replaced-account metadata indefinitely.
      while (this.junkScans.size > 16) this.junkScans.delete(this.junkScans.keys().next().value!)
      return items.map(mail => ({ ...mail }))
    } finally { if (this.junkFlights.get(scope) === flight) this.junkFlights.delete(scope); flight.finish() }
  }
  /** Preserve the old browsable-directory contract: containers are metadata only. */
  folders(accountId: string, isCancelled?: () => boolean) { return this.run(accountId, async (adapter, session) => (await adapter.folders(session)).filter(folder => folder.selectable !== false), { isCancelled }) }
  /** Read-only discovery through an optional adapter port. Never moves mail,
   *  never falls back to a guessed folder id, and never scans all folders. */
  specialFolder(accountId: string, target: 'archive' | 'trash', isCancelled?: () => boolean): Promise<ExternalFolder> {
    if (target !== 'archive' && target !== 'trash') throw new ExternalMailError('validation', '目标文件夹类型无效。')
    return this.run(accountId, async (adapter, session) => {
      checkSyncCancelled(isCancelled)
      if (typeof adapter.specialFolder !== 'function') throw new ExternalMailError('permission', '此服务不支持只读发现归档或回收箱文件夹，请使用官方客户端。')
      const folder = await adapter.specialFolder(session, target)
      checkSyncCancelled(isCancelled)
      if (!folder || typeof folder.name !== 'string' || !folder.name.trim() || folder.selectable === false || folder.searchUse !== target) throw new ExternalMailError('protocol', '特殊文件夹身份与目标不匹配，已停止使用。')
      opaqueId(folder.id)
      return { ...folder, searchUse: target }
    }, { isCancelled })
  }
  // Unified inbox entry point. Microsoft must resolve a real opaque folder id via
  // its adapter; the IMAP family uses the canonical INBOX without a directory scan.
  inbox(accountId: string): Promise<ExternalFolder> {
    return this.run(accountId, async (adapter, session) => {
      if (session.account.provider === 'microsoft') {
        if (typeof adapter.inbox !== 'function') throw new ExternalMailError('protocol', '微软账户缺少收件箱实现，无法加载聚合收件箱。')
        return adapter.inbox(session)
      }
      return { id: CANONICAL_IMAP_INBOX_ID, name: 'INBOX' }
    })
  }
  list(accountId: string, options: ListExternalOptions, isCancelled?: () => boolean) {
    opaqueId(options.folderId)
    if ((options.query?.length || 0) > 200 || /[\r\n\x00]/.test(options.query || '') || (options.cursor?.length || 0) > 16384) throw new ExternalMailError('validation', '搜索词或翻页游标无效，请重新搜索。')
    return this.run(accountId, async (adapter, session) => { const page=await adapter.list(session, options);return {...page,items:page.items.map(mail=>this.bindMessage(session,mail,options.folderId))} }, { isCancelled })
  }
  get(accountId: string, folderId: string, id: string) {
    opaqueId(folderId); opaqueId(id)
    return this.run(accountId, async (adapter, session) => this.bindMessage(session,await adapter.get(session, folderId, id),folderId,id), {}, 'interactive')
  }
  flags(accountId: string, folderId: string, id: string, patch: { isRead?: boolean; isFlagged?: boolean }) {
    opaqueId(folderId); opaqueId(id)
    return this.run(accountId, async (adapter, session) => {
      if (session.account.readOnly) throw new ExternalMailError('permission', '此账户以只读模式连接，请重新授权后再修改。')
      const scope=this.store.cacheScope(session);invalidateLocalScope(scope)
      try { await adapter.flags(session, folderId, id, patch) } finally { invalidateLocalScope(scope) }
      // Re-read after the write; ANY read failure leaves the write result unknown.
      try {
        const result = await adapter.get(session, folderId, id)
        if (result.id !== id || result.folderId !== folderId || (patch.isRead !== undefined && result.isRead !== patch.isRead) || (patch.isFlagged !== undefined && result.isFlagged !== patch.isFlagged)) throw new ExternalMailError('unknown', '邮件标记回读不匹配。', true)
        return this.bindMessage(session,result,folderId,id)
      } catch { throw new ExternalMailError('unknown', '邮件标记可能已更新，但回读未完成。请先到服务商核对，不要重复操作。', true) }
    }, undefined, 'interactive')
  }
  moveSpecial(accountId: string, folderId: string, id: string, target: 'archive' | 'trash') {
    opaqueId(folderId); opaqueId(id)
    if (target !== 'archive' && target !== 'trash') throw new ExternalMailError('validation', '目标文件夹类型无效。')
    let moved = false
    return this.run(accountId, async (adapter, session) => {
      if (session.account.readOnly) throw new ExternalMailError('permission', '此账户以只读模式连接，不能归档或删除邮件。')
      if (!adapter.moveSpecial) throw new ExternalMailError('permission', '此服务暂不支持安全移动，请使用官方客户端。')
      const scope=this.store.cacheScope(session);invalidateLocalScope(scope)
      try { await adapter.moveSpecial(session, folderId, id, target, () => this.store.assertCurrent(session)) } finally { invalidateLocalScope(scope) }
      moved = true
    }, undefined, 'interactive').catch(error => {
      if (moved) throw new ExternalMailError('unknown', '邮件移动后账户状态已变化，结果需在服务商核对；请勿重复操作。', true)
      throw error
    })
  }
  async attachment(accountId: string, mail: ExternalMessage, attachment: ExternalAttachment): Promise<Uint8Array> {
    if (!Number.isSafeInteger(attachment.size) || attachment.size < 0 || attachment.size > EXTERNAL_MAIL_LIMIT) throw new ExternalMailError('too-large', '附件超过 8 MiB 的安全上限，请使用官方客户端下载。')
    opaqueId(mail.id); opaqueId(mail.folderId); opaqueId(attachment.id)
    const matches = mail.attachments?.filter(item => item.id === attachment.id) || []
    const canonical = matches[0]
    if (matches.length !== 1 || !canonical || canonical.size !== attachment.size || canonical.filename !== attachment.filename || canonical.contentType !== attachment.contentType || canonical.content !== attachment.content) throw new ExternalMailError('protocol', '附件与当前邮件不匹配，请重新打开邮件。')
    return this.run(accountId, async (adapter, session) => {
      if(mail.accountId!==session.account.id)throw new ExternalMailError('protocol','附件来源账户不匹配，请重新打开邮件。')
      const scope=this.store.cacheScope(session),token=cacheGeneration(scope),id=externalAttachmentCacheId(mail.folderId,mail.id,canonical.id)
      const stored=await cachedValue<{base64:string;filename:string;contentType:string;size:number}>(scope,id,'attachment')
      if(stored&&stored.filename===canonical.filename&&stored.contentType===canonical.contentType&&stored.size===canonical.size){const bytes=stored.base64===''?new Uint8Array(0):Data.fromBase64String(stored.base64)?.toUint8Array();if(bytes&&bytes.byteLength===canonical.size){this.store.assertCurrent(session);if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，请重新打开。');return bytes}}
      // Do not trust caller-supplied byte arrays outside the open MIME message.
      const content = canonical.content ?? await adapter.attachment?.(session, mail, canonical)
      if (!(content instanceof Uint8Array) || content.byteLength > EXTERNAL_MAIL_LIMIT || content.byteLength !== canonical.size) throw new ExternalMailError('protocol', '附件内容或大小无法核对，已停止导出。')
      this.store.assertCurrent(session)
      if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，请重新打开。')
      const bytes=content.length?Data.fromUint8Array(content):null
      if(!content.length||bytes)await cacheValue(scope,id,'attachment',{base64:bytes?.toBase64String()||'',filename:canonical.filename,contentType:canonical.contentType,size:canonical.size},{},token)
      this.store.assertCurrent(session)
      if(token!==cacheGeneration(scope))throw new ExternalMailError('cancelled','邮件状态已变化，请重新打开。')
      return content
    }, {}, 'interactive')
  }
  async send(accountId: string, input: ExternalDraft): Promise<AcceptedMessage> {
    const draft = validateDraft(input)
    const { session, adapter } = this.context(accountId)
    if (session.account.readOnly) throw new ExternalMailError('permission', '此账户以只读模式连接，不能发送邮件。')
    if (this.store.pending(session.account)) throw new ExternalMailError('unknown', '上次发送结果待核对，请先到官方网页检查已发送邮件。', true)
    // Persist BEFORE contacting the server. App exit / timeout must not silently unlock.
    this.store.setPending(session.account, true)
    let result: AcceptedMessage
    try {
      result = await adapter.send(session, draft)
      if (result?.accepted !== true) throw new ExternalMailError('unknown', '服务端发送结果无法确认，请先核对已发送邮件。', true)
    } catch (error) {
      if (error instanceof ExternalMailError && !error.uncertain) this.store.setPending(session.account, false)
      if (error instanceof ExternalMailError) throw error
      throw new ExternalMailError('unknown', '发送结果不明，请先核对官方网页的已发送邮件，不要重复发送。', true)
    }
    // A failure to clear the lock remains conservative even after server acceptance.
    this.store.setPending(session.account, false)
    return result
  }
  pending(account: ExternalAccount): boolean { return this.store.pending(account) }
  acknowledgePending(account: ExternalAccount): void { this.store.setPending(account, false) }
}
export const externalMailService = new ExternalMailService(externalAccountStore, { imap: imapAdapter, microsoft: microsoftAdapter })
