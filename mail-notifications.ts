import { Notification } from 'scripting'
import type { UnifiedMail } from './aggregate-inbox'
import { DEFAULT_MAIL_NOTIFICATIONS, MAIL_NOTIFICATION_LIMITS, normalizeMailNotificationPreferences, planMailNotificationPage } from './mail-notification-core'
import type { MailNotificationPage, MailNotificationPreferences } from './mail-notification-core'
export type { MailNotificationPreferences }
const PREFERENCES_KEY = 'seek-mail.notification-preferences.v1'
const STATE_KEY = 'seek-mail.notification-state.v1'
const listeners = new Set<() => void>()
let status = ''
function emit() { for (const listener of listeners) { try { listener() } catch {} } }
function report(value: string) { if (status !== value) { status = value; emit() } }
export function subscribeMailNotifications(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener) } }
export function mailNotificationStatus(): string {
  if (status) return status
  const preferences = getMailNotificationPreferences()
  return status || (preferences.enabled ? '本机提醒已保存为开启，等待本次前台同步；系统权限尚未核实。后台状态请在 N1 绑定页单独查询。' : '本机提醒尚未开启。后台状态请在 N1 绑定页单独查询。')
}
export function getMailNotificationPreferences(): MailNotificationPreferences {
  try { return normalizeMailNotificationPreferences(Storage.get(PREFERENCES_KEY)) }
  catch { report('通知偏好未能读取，本机提醒已安全暂停。'); return { ...DEFAULT_MAIL_NOTIFICATIONS } }
}
export type MailNotificationDelivery = { title: string; body: string; silent: boolean; threadIdentifier: string }
export type MailNotificationPorts = {
  preferences: () => MailNotificationPreferences
  read: () => unknown
  write: (value: unknown) => boolean
  schedule: (value: MailNotificationDelivery) => Promise<boolean>
  now: () => number
  delay: (action: () => void, ms: number) => unknown
  clear: (timer: unknown) => void
  status: (text: string) => void
}
/** Single in-process coordinator: save hashes BEFORE scheduling for at-most-once
 * best-effort delivery. A schedule failure/crash is not replayed (no duplicate storm).
 * Storage writes are asynchronous on disk; there is no cross-process exactly-once claim. */
export class MailNotificationController {
  private pending: Array<{ count: number; activation: number; current: () => boolean }> = []
  private timer: unknown
  private sending = false
  constructor(private io: MailNotificationPorts) {}
  private valid(current: () => boolean) { try { return current() === true } catch { return false } }
  discard() { if (this.timer !== undefined) this.io.clear(this.timer); this.timer = undefined; this.pending = [] }
  private arm() {
    if (this.timer !== undefined || !this.pending.length || this.sending) return
    this.timer = this.io.delay(() => { this.timer = undefined; void this.flush() }, MAIL_NOTIFICATION_LIMITS.debounceMs)
  }
  observe(page: MailNotificationPage, current: () => boolean) {
    if (!this.valid(current)) return
    try {
      const preferences = this.io.preferences()
      if (!preferences.enabled) return
      const result = planMailNotificationPage(this.io.read(), page, preferences, this.io.now())
      if (!this.valid(current) || this.io.preferences().activation !== preferences.activation) return
      if (!this.io.write(result.state)) { this.io.status('通知去重状态未能保存，本次不发送提醒。'); return }
      if (!result.count) { if (result.baseline) this.io.status('已建立本机通知基线，已有邮件不会补发。'); return }
      this.pending.push({ count: result.count, activation: preferences.activation, current })
      this.pending = this.pending.slice(-MAIL_NOTIFICATION_LIMITS.sources)
      this.arm()
    } catch { this.io.status('本机通知状态未能处理，本次未发送提醒；邮件同步不受影响。') }
  }
  async flush(): Promise<void> {
    if (this.sending) return
    this.sending = true
    const pending = this.pending; this.pending = []
    try {
      const preferences = this.io.preferences()
      const count = preferences.enabled ? pending.filter(item => item.activation === preferences.activation && this.valid(item.current)).reduce((sum, item) => sum + item.count, 0) : 0
      if (!count) return
      const accepted = await this.io.schedule({ title: 'Seek Mail · 新邮件', body: `发现 ${count} 封新未读邮件，打开收件箱查看。`, silent: !preferences.sound, threadIdentifier: 'seek-mail.new-mail' })
      this.io.status(accepted ? '新邮件提醒已提交给系统；实际显示由通知设置与专注模式决定。' : '系统未接受新邮件提醒，请检查 iOS 中 Scripting 的通知权限；本次不自动重发。')
    } catch { this.io.status('新邮件提醒未能确认提交，请检查系统通知设置；本次不自动重发。') }
    finally { this.sending = false; this.arm() }
  }
}
const controller = new MailNotificationController({
  preferences: getMailNotificationPreferences,
  read: () => Storage.get(STATE_KEY),
  write: value => Storage.set(STATE_KEY, value),
  schedule: value => Notification.schedule({ ...value, iconImageData: { systemImage: 'envelope.badge', color: 'systemBlue' } }),
  now: () => Date.now(), delay: (action, ms) => setTimeout(action, ms), clear: timer => clearTimeout(timer as ReturnType<typeof setTimeout>), status: report,
})
export function saveMailNotificationPreferences(value: MailNotificationPreferences): void {
  const previous = getMailNotificationPreferences()
  const activation = value.enabled !== previous.enabled || value.enabled && !previous.activation ? Math.max(Date.now(), previous.activation + 1) : previous.activation
  const next = normalizeMailNotificationPreferences({ ...value, activation })
  try {
    if (!Storage.set(PREFERENCES_KEY, next)) throw new Error()
    const readback = normalizeMailNotificationPreferences(Storage.get(PREFERENCES_KEY))
    if (JSON.stringify(next) !== JSON.stringify(readback)) throw new Error()
  } catch { throw new Error('通知偏好未能保存，请稍后重试。') }
  if (next.activation !== previous.activation || !next.enabled) controller.discard()
  report(next.enabled ? '本机提醒已开启；各账户首次同步只建立基线，后续新未读邮件才提醒。' : '本机新邮件提醒已关闭。远程服务器需单独停用。')
  emit()
}
export type MailNotificationObservation = { sourceId: string; scope: string; items: UnifiedMail[]; current: () => boolean }
/** Accept only a provider's real first inbox page, never UI hydration or search. */
export function observeMailNotificationPage(event: MailNotificationObservation): void {
  const items = event.items.filter(item => item.sourceId === event.sourceId && (item.sourceKind !== 'seek' || item.folderId === 'inbox' && !['archived', 'spam', 'pending_delete', 'snoozed'].includes(item.seekMail?.status || '')))
  const partitions = new Set(items.filter(item => item.sourceKind === 'external').map(item => JSON.stringify([item.folderId, /^(?:imap|qq|gmail)$/.test(item.provider) ? /^([1-9]\d*):[1-9]\d*$/.exec(item.messageId)?.[1] || 'invalid' : 'graph'])))
  if (partitions.size > 1 || [...partitions].some(value => value.includes('invalid'))) { report('收件箱身份发生变化，未发送本次提醒。'); return }
  controller.observe({ sourceId: event.sourceId, scope: event.scope, partition: [...partitions][0] || '', rows: items.map(item => ({ key: item.key, receivedAt: item.receivedAt, isRead: item.isRead })) }, event.current)
}
export function discardPendingMailNotifications() { controller.discard() }
/** Call only after an explicit UI confirmation. Does not enable reminders or read mail. */
export async function sendMailNotificationTest(): Promise<boolean> {
  try {
    return await Notification.schedule({ title: 'Seek Mail · 通知测试', body: '这是一条本机测试通知，不包含真实邮件内容。', silent: !getMailNotificationPreferences().sound, threadIdentifier: 'seek-mail.notification-test', iconImageData: { systemImage: 'bell.badge', color: 'systemBlue' } })
  } catch { return false }
}
