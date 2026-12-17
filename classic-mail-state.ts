import type { Mail, UnreadMail } from './api'

export type ClassicMailScope = { folder: string; customFolderId?: number; tagId: number }
export type ClassicMailUpdate = { items: Mail[]; outcome: 'missing' | 'updated' | 'removed' }

/** Apply a detail response only to the exact mailbox/message row already in the loaded window. */
export function applyClassicMailUpdate(items: Mail[], incoming: Mail, scope: ClassicMailScope): ClassicMailUpdate {
  const previous = items.find(item => item.id === incoming.id && item.mailboxId === incoming.mailboxId)
  if (!previous) return { items, outcome: 'missing' }

  // Some detail responses omit folder/tags. Missing metadata is unknown, not evidence of a move.
  const merged: Mail = {
    ...previous,
    ...incoming,
    folderId: incoming.folderId !== undefined ? incoming.folderId : previous.folderId,
    tags: incoming.tags !== undefined ? incoming.tags : previous.tags,
  }
  const leftCurrentFolder = (scope.customFolderId !== undefined && merged.folderId !== undefined && merged.folderId !== scope.customFolderId)
    || (scope.folder === 'inbox' && merged.folderId !== undefined && merged.folderId !== null)
  const leftCurrentTag = scope.tagId !== 0 && merged.tags !== undefined && !merged.tags.some(tag => tag.id === scope.tagId)
  if (leftCurrentFolder || leftCurrentTag) {
    return {
      items: items.filter(item => item.id !== incoming.id || item.mailboxId !== incoming.mailboxId),
      outcome: 'removed',
    }
  }
  return {
    items: items.map(item => item.id === merged.id && item.mailboxId === merged.mailboxId ? merged : item),
    outcome: 'updated',
  }
}

/** Remove one exact composite identity; duplicate provider IDs in other accounts survive. */
export function removeClassicMail(items: Mail[], id: number, mailboxId: number): Mail[] {
  if (!items.some(item => item.id === id && item.mailboxId === mailboxId)) return items
  return items.filter(item => item.id !== id || item.mailboxId !== mailboxId)
}

/** Keep a live unread reader's row reversible without changing the server cursor. */
export function applyUnreadReaderUpdate(items: UnreadMail[], origin: UnreadMail, incoming: Mail, originIndex: number): UnreadMail[] {
  if (incoming.id !== origin.id || incoming.mailboxId !== origin.mailboxId) return items
  const same = (item: UnreadMail) => item.id === origin.id && item.mailboxId === origin.mailboxId
  if (incoming.isRead === true) return items.filter(item => !same(item))
  if (incoming.isRead !== false) return items
  const summary: UnreadMail = {
    ...origin,
    fromAddress: incoming.fromAddress,
    fromName: incoming.fromName || origin.fromName,
    subject: incoming.subject || '',
    receivedAt: incoming.receivedAt || incoming.createdAt || origin.receivedAt,
  }
  if (items.some(same)) return items.map(item => same(item) ? summary : item)
  const next = items.slice()
  const at = Number.isSafeInteger(originIndex) ? Math.min(Math.max(originIndex, 0), next.length) : next.length
  next.splice(at, 0, summary)
  return next
}
