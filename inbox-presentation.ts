import type { InboxMode, UnifiedMail } from './aggregate-inbox'
import { accountColors } from './spark-theme'

export type InboxGroup = { id: string; title: string; emphasized: boolean; items: UnifiedMail[] }
// Seek uses the user-approved archive folder; external providers use special-use archive.
export function inboxSwipePresentation(item: Pick<UnifiedMail, 'sourceKind'>) {
  return {
    title: '归档',
    systemImage: 'archivebox',
    hint: `打开邮件详情；右滑归档${item.sourceKind === 'seek' ? '至“归档”文件夹，不存在时先确认创建' : ''}，左滑删除，删除前需要确认`,
  }
}
export function sourceColor(sourceId: string): typeof accountColors[number] {
  let hash = 0
  for (const character of sourceId) hash = ((hash * 31) + character.charCodeAt(0)) >>> 0
  return accountColors[hash % accountColors.length]
}
export function senderInitials(name: string): string {
  const clean = name.trim().replace(/\s+/g, ' ')
  if (!clean) return '?'
  const words = clean.split(' ')
  if (words.length > 1) return `${Array.from(words[0])[0] || ''}${Array.from(words[words.length - 1])[0] || ''}`.toUpperCase()
  return Array.from(clean.split('@')[0]).slice(0, 2).join('').toUpperCase() || '?'
}
function date(value?: string): Date | undefined {
  if (!value) return undefined
  const result = new Date(value)
  return Number.isFinite(result.getTime()) ? result : undefined
}
function dayKey(value: Date): string { return `${value.getFullYear()}-${value.getMonth()}-${value.getDate()}` }
export function inboxDate(value?: string, now = new Date()): string {
  const received = date(value)
  if (!received) return ''
  if (dayKey(received) === dayKey(now)) return received.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1)
  if (dayKey(received) === dayKey(yesterday)) return '昨天'
  return received.getFullYear() === now.getFullYear() ? `${received.getMonth() + 1}/${received.getDate()}` : `${received.getFullYear()}/${received.getMonth() + 1}/${received.getDate()}`
}
export function visibleInboxItems(items: UnifiedMail[], mode: InboxMode, sourceId: string, query = ''): UnifiedMail[] {
  const needle = query.replace(/\s+/g, ' ').trim().toLocaleLowerCase()
  return items.filter(item => {
    if (sourceId !== 'all' && item.sourceId !== sourceId) return false
    if (mode === 'unread' && item.isRead) return false
    if (mode === 'starred' && !item.isFlagged) return false
    return !needle || [item.fromName, item.fromAddress, item.subject, item.snippet, item.accountLabel].filter(Boolean).join(' ').replace(/\s+/g, ' ').toLocaleLowerCase().includes(needle)
  })
}
// Simple-list mode follows the engine's chronological order. Optional star
// emphasis is presentation-only and never infers priority or thread counts.
export function groupInboxItems(items: UnifiedMail[], mode: InboxMode, now = new Date(), searching = false, emphasizeStars = false): InboxGroup[] {
  const groups: InboxGroup[] = []
  const flagged = emphasizeStars && mode === 'all' && !searching ? items.filter(item => item.isFlagged) : []
  if (flagged.length) groups.push({ id: 'starred', title: '星标', emphasized: true, items: flagged })
  const remaining = flagged.length ? items.filter(item => !item.isFlagged) : items
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1)
  const todayKey = dayKey(now), yesterdayKey = dayKey(yesterday)
  const byDay = new Map<string, InboxGroup>()
  for (const item of remaining) {
    const received = date(item.receivedAt)
    const key = received ? dayKey(received) : 'unknown'
    let group = byDay.get(key)
    if (!group) {
      const title = !received ? '更早' : key === todayKey ? '今天' : key === yesterdayKey ? '昨天' : `${received.getFullYear() === now.getFullYear() ? '' : `${received.getFullYear()}年`}${received.getMonth() + 1}月${received.getDate()}日`
      group = { id: key, title, emphasized: false, items: [] }; byDay.set(key, group); groups.push(group)
    }
    group.items.push(item)
  }
  return groups
}

// These are explicitly loaded-window counts, never server-wide unread totals.
export function loadedUnreadBySource(items: UnifiedMail[]): Record<string, number> {
  const counts: Record<string, number> = Object.create(null)
  const seen = new Set<string>()
  for (const item of items) {
    if (seen.has(item.key)) continue
    seen.add(item.key)
    if (!item.isRead) counts[item.sourceId] = (counts[item.sourceId] || 0) + 1
  }
  return counts
}
