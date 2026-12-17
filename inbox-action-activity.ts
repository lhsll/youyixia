import type { InboxMode, UnifiedMail } from './aggregate-inbox'
export type PendingInboxEffect = 'remove' | 'read'

/** Session-only UI activity. No optimistic success, message bodies, or persisted queue. */
export class InboxActionActivity {
  private claimedKeys = new Set<string>()
  private pendingKeys = new Map<string, PendingInboxEffect | undefined>()
  private preparingKeys = new Set<string>()
  private scopes: ReadonlyMap<string, string> = new Map()
  private inflightKeys = new Set<string>()
  private uncertainScopes = new Map<string, string>()
  uncertain(key: string) { return this.uncertainScopes.has(key) }
  uncertainScope(key: string) { return this.uncertainScopes.get(key) }
  markUncertain(key: string, scope: string) { this.uncertainScopes.set(key, scope) }
  acknowledge(key: string) { this.uncertainScopes.delete(key) }
  setSourceScopes(scopes: ReadonlyMap<string, string>) { this.scopes = scopes }
  scope(key: string): string {
    const colon = key.indexOf(':'), length = Number(key.slice(0, colon))
    const source = colon > 0 && Number.isSafeInteger(length) && length > 0 ? key.slice(colon + 1, colon + 1 + length) : ''
    return this.scopes.get(source) || ''
  }
  private stateKey(key: string, scope = this.scope(key)) { return JSON.stringify([scope, key]) }
  private current(stateKey: string) { const [scope, key] = JSON.parse(stateKey) as string[]; return scope === this.scope(key) }
  private confirmationKey = ''
  private removedKeys = new Set<string>()
  private completedReadKeys = new Set<string>()

  claimed(key: string) { return this.claimedKeys.has(this.stateKey(key)) }
  pending(key: string) { return this.pendingKeys.has(this.stateKey(key)) }
  preparing(key: string) { return this.preparingKeys.has(this.stateKey(key)) }
  preparingCount() { return this.preparingKeys.size }
  anyPreparing() { return this.preparingKeys.size > 0 }
  prepare(key: string) { if (!this.claimed(key) || this.pending(key)) return false; this.preparingKeys.add(this.stateKey(key)); return true }
  confirming() { return !!this.confirmationKey && this.current(this.confirmationKey) }
  beginConfirmation(key: string) {
    if (!this.claimed(key) || this.confirming() || this.pending(key)) return false
    this.confirmationKey = this.stateKey(key); return true
  }
  endConfirmation(key: string, scope = this.scope(key)) { if (this.confirmationKey === this.stateKey(key, scope)) this.confirmationKey = '' }
  /** Counts submitted requests across scopes so a credential switch cannot make
   * the activity indicator falsely disappear while the old request is in flight. */
  pendingCount() { return this.pendingKeys.size }
  anyPending() { return this.pendingKeys.size > 0 }
  inflight(key: string) { return this.inflightKeys.has(key) }
  inflightCount() { return this.inflightKeys.size }
  claim(key: string, needsConfirmation = false): boolean {
    if (!key || this.confirming() || this.claimed(key) || this.inflightKeys.has(key)) return false
    const stateKey = this.stateKey(key)
    this.claimedKeys.add(stateKey)
    this.inflightKeys.add(key)
    if (needsConfirmation) this.confirmationKey = stateKey
    return true
  }
  submit(key: string): boolean {
    if (!this.claimed(key) || this.pending(key)) return false
    const stateKey = this.stateKey(key)
    if (this.confirmationKey === stateKey) this.confirmationKey = ''
    this.preparingKeys.delete(stateKey)
    this.pendingKeys.set(stateKey, undefined)
    return true
  }
  /** Presentation only. Never feed this result back into canonical header state. */
  stage(key: string, effect: PendingInboxEffect): boolean {
    const stateKey = this.stateKey(key)
    if (!this.pendingKeys.has(stateKey)) return false
    this.pendingKeys.set(stateKey, effect); return true
  }
  presentation(items: UnifiedMail[], mode: InboxMode): UnifiedMail[] {
    return items.filter(item => { const effect = this.pendingKeys.get(this.stateKey(item.key)); return effect !== 'remove' && !(effect === 'read' && mode === 'unread') })
  }
  /** Cache hydration must not erase the only rollback copy of a pending header.
   * Incoming headers win; missing preparing/pending keys in active sources survive. */
  hydrate(old: UnifiedMail[], incoming: UnifiedMail[], allowedSources: ReadonlySet<string>): UnifiedMail[] {
    const seen = new Set(incoming.map(item => item.key))
    const retained = old.filter(item => allowedSources.has(item.sourceId) && (this.pending(item.key) || this.preparing(item.key)) && !seen.has(item.key))
    return this.project([...incoming, ...retained].sort((a, b) => ((Date.parse(b.receivedAt || '') || 0) - (Date.parse(a.receivedAt || '') || 0)) || a.key.localeCompare(b.key)))
  }
  /** A refresh may have replaced the window while the request was pending. Keep
   * newer headers; only restore a missing snapshot in the caller-verified scope. */
  recover(items: UnifiedMail[], item: UnifiedMail, eligible: boolean): UnifiedMail[] {
    if (!eligible || this.removedKeys.has(this.stateKey(item.key)) || items.some(value => value.key === item.key)) return items
    return [...items, item].sort((a, b) => ((Date.parse(b.receivedAt || '') || 0) - (Date.parse(a.receivedAt || '') || 0)) || a.key.localeCompare(b.key))
  }
  release(key: string, scope = this.scope(key)) {
    const stateKey = this.stateKey(key, scope)
    if (!this.claimedKeys.delete(stateKey)) return
    this.pendingKeys.delete(stateKey); this.preparingKeys.delete(stateKey); this.inflightKeys.delete(key)
    if (this.confirmationKey === stateKey) this.confirmationKey = ''
  }
  // Call only after the action gate receives the provider's successful response.
  commitRemoval(key: string, scope = this.scope(key)) { const stateKey = this.stateKey(key, scope); this.removedKeys.add(stateKey); this.completedReadKeys.delete(stateKey) }
  commitRead(key: string, scope = this.scope(key)) { const stateKey = this.stateKey(key, scope); if (!this.removedKeys.has(stateKey)) this.completedReadKeys.add(stateKey) }
  readerUpdated(key: string, scope = this.scope(key)) { if (!this.pending(key)) this.completedReadKeys.delete(this.stateKey(key, scope)) }
  // Cached hydration is not authoritative enough to revoke an acknowledged
  // deletion/read. Retain session projections across refresh and search.
  beginRefresh() {}
  project(items: UnifiedMail[]): UnifiedMail[] {
    return items.filter(item => !this.removedKeys.has(this.stateKey(item.key))).map(item => {
      if (!this.completedReadKeys.has(this.stateKey(item.key)) || item.isRead) return item
      return { ...item, isRead: true,
        ...(item.seekMail ? { seekMail: { ...item.seekMail, isRead: true } } : {}),
        ...(item.externalMail ? { externalMail: { ...item.externalMail, isRead: true } } : {}),
      }
    })
  }
}
