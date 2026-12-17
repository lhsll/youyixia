import { createHash } from 'node:crypto'

/** Notification state contains hashes/counts/times only: no addresses, subjects or bodies. */
export type MailNotificationPreferences = { enabled: boolean; sound: boolean; activation: number }
export const DEFAULT_MAIL_NOTIFICATIONS: MailNotificationPreferences = { enabled: false, sound: true, activation: 0 }
export const MAIL_NOTIFICATION_LIMITS = { sources: 64, seen: 200, rows: 150, maxIdleMs: 7 * 86400_000, debounceMs: 1500, foregroundMs: 120_000 } as const
export type MailNotificationRow = { key: string; receivedAt?: string; isRead: boolean }
export type MailNotificationPage = { sourceId: string; scope: string; partition: string; rows: MailNotificationRow[] }
type Source = { baselineAt: number; at: number; watermark: number; partition: string; seen: string[] }
export type MailNotificationState = { version: 1; activation: number; sources: Record<string, Source> }
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
export function normalizeMailNotificationPreferences(value: unknown): MailNotificationPreferences {
  const raw = value && typeof value === 'object' ? value as Partial<MailNotificationPreferences> : {}
  return { enabled: raw.enabled === true && time(raw.activation) && raw.activation > 0, sound: raw.sound !== false, activation: time(raw.activation) ? raw.activation : 0 }
}
export function emptyMailNotificationState(activation: number): MailNotificationState { return { version: 1, activation, sources: {} } }
export function parseMailNotificationState(value: unknown, activation: number): MailNotificationState {
  const raw = value as MailNotificationState | null
  if (!raw || raw.version !== 1 || raw.activation !== activation || !raw.sources || typeof raw.sources !== 'object' || Array.isArray(raw.sources)) return emptyMailNotificationState(activation)
  const sources: Record<string, Source> = {}
  for (const [id, source] of Object.entries(raw.sources).slice(0, MAIL_NOTIFICATION_LIMITS.sources)) {
    if (!isHash(id) || !source || !time(source.baselineAt) || !time(source.at) || !time(source.watermark) || typeof source.partition !== 'string' || source.partition !== '' && !isHash(source.partition) || !Array.isArray(source.seen) || !source.seen.every(isHash)) continue
    sources[id] = { baselineAt: source.baselineAt, at: source.at, watermark: source.watermark, partition: source.partition, seen: source.seen.slice(0, MAIL_NOTIFICATION_LIMITS.seen) }
  }
  return { version: 1, activation, sources }
}
/** Every valid first server page is observed. Cached/backfill/search rows never enter here.
 *  A new credential/folder/UIDVALIDITY or activation establishes a silent baseline.
 *  Conservative receive-time cutoff excludes old restored/imported mail, at the cost
 *  of missing mail with a delayed/incorrect sender date. This is not an exact inbox count. */
export function planMailNotificationPage(stateValue: unknown, page: MailNotificationPage, preferences: MailNotificationPreferences, now: number): { state: MailNotificationState; count: number; baseline: boolean } {
  if (!time(now) || !page.sourceId || !page.scope || page.sourceId.length > 512 || page.scope.length > 1024 || page.partition.length > 8192) throw new Error('通知来源无效。')
  const state = parseMailNotificationState(stateValue, preferences.activation)
  if (!preferences.enabled) return { state, count: 0, baseline: false }
  const id = digest(JSON.stringify([page.sourceId, page.scope]))
  const partition = page.partition ? digest(page.partition) : ''
  const previous = state.sources[id]
  const rows = page.rows.slice(0, MAIL_NOTIFICATION_LIMITS.rows).filter(row => row && typeof row.key === 'string' && row.key.length > 0 && row.key.length <= 16384).map(row => ({ id: digest(row.key), received: Date.parse(row.receivedAt || ''), unread: row.isRead === false }))
  const baseline = !previous || now < previous.at || now - previous.at > MAIL_NOTIFICATION_LIMITS.maxIdleMs || !!(partition && previous.partition && partition !== previous.partition)
  const oldSeen = new Set(previous?.seen || [])
  const seen = new Set<string>()
  let count = 0, watermark = baseline ? now : previous.watermark
  for (const row of rows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    const dated = Number.isFinite(row.received) && row.received >= 0 && row.received <= now + 60_000
    if (!baseline && dated && row.unread && !oldSeen.has(row.id) && row.received >= previous.baselineAt && row.received >= previous.watermark) count++
    if (dated) watermark = Math.max(watermark, Math.min(now, row.received))
  }
  const next: Source = { baselineAt: baseline ? now : previous.baselineAt, at: now, watermark, partition: partition || previous?.partition || '', seen: [...seen, ...(baseline ? [] : previous.seen)].filter((value, index, values) => values.indexOf(value) === index).slice(0, MAIL_NOTIFICATION_LIMITS.seen) }
  const entries = Object.entries({ ...state.sources, [id]: next }).sort((a, b) => b[1].at - a[1].at).slice(0, MAIL_NOTIFICATION_LIMITS.sources)
  return { state: { version: 1, activation: preferences.activation, sources: Object.fromEntries(entries) }, count, baseline }
}
