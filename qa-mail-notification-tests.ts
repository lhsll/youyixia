// Fake stores/clock/timers/schedule only. No Notification.schedule, Keychain or live mail.
import { Script } from 'scripting'
import { DEFAULT_MAIL_NOTIFICATIONS, MAIL_NOTIFICATION_LIMITS, normalizeMailNotificationPreferences, planMailNotificationPage, parseMailNotificationState } from './mail-notification-core'
import type { MailNotificationPage, MailNotificationPreferences, MailNotificationRow, MailNotificationState } from './mail-notification-core'
import { MailNotificationController } from './mail-notifications'
import type { MailNotificationDelivery } from './mail-notifications'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('FAIL ' + label); checks.push(label) }
const start = Date.parse('2026-12-07T02:20:00Z')
const preferences: MailNotificationPreferences = { enabled: true, sound: true, activation: start }
function row(key: string, after = 1000, isRead = false) { return { key, receivedAt: new Date(start + after).toISOString(), isRead } }
function page(rows: MailNotificationRow[] = [row('known', -86400_000)], sourceId = 'external:fixture', scope = 'synthetic-scope', partition = 'inbox:validity1'): MailNotificationPage { return { sourceId, scope, partition, rows } }
function fixture() {
  let state: unknown = null, prefs = { ...preferences }, now = start, writeOK = true, accepted = true
  const counts = { reads: 0, writes: 0, scheduled: [] as MailNotificationDelivery[], statuses: [] as string[] }
  const timers = new Map<number, () => void>(); let serial = 0
  const controller = new MailNotificationController({ preferences: () => prefs, read: () => { counts.reads++; return state }, write: next => { counts.writes++; if (writeOK) state = next; return writeOK }, schedule: async value => { counts.scheduled.push(value); return accepted }, now: () => now, delay: action => { const id = ++serial; timers.set(id, action); return id }, clear: timer => { timers.delete(timer as number) }, status: text => counts.statuses.push(text) })
  return { controller, counts, timers, get state() { return state }, set state(value) { state = value }, get prefs() { return prefs }, set prefs(value) { prefs = value }, set now(value: number) { now = value }, set writeOK(value: boolean) { writeOK = value }, set accepted(value: boolean) { accepted = value }, tick: async () => { const jobs = [...timers]; for (const [id, action] of jobs) { timers.delete(id); action() }; await Promise.resolve(); await Promise.resolve() } }
}
async function main() {
  check(!DEFAULT_MAIL_NOTIFICATIONS.enabled && DEFAULT_MAIL_NOTIFICATIONS.sound, 'reminders default off, generic content and ordinary sound policy')
  for (const raw of [null, {}, [], { enabled: true }, { enabled: true, activation: -1 }, { enabled: true, activation: 'x' }]) check(!normalizeMailNotificationPreferences(raw).enabled, 'malformed or incomplete preferences fail disabled')
  check(normalizeMailNotificationPreferences(preferences).enabled, 'explicit valid activation permits enabling')
  let first = planMailNotificationPage(null, page(), preferences, start)
  check(first.baseline && first.count === 0, 'first server snapshot silently establishes baseline')
  const serialized = JSON.stringify(first.state)
  check(!serialized.includes('known') && !serialized.includes('synthetic-scope') && !serialized.includes('external:fixture') && !serialized.includes('validity1'), 'persistent state retains hashes/times only, no raw message/account/folder identities')
  let found = planMailNotificationPage(first.state, page([row('new')]), preferences, start + 2000)
  check(found.count === 1 && !found.baseline, 'new unread mail newer than baseline produces one candidate')
  check(planMailNotificationPage(found.state, page([row('new')]), preferences, start + 3000).count === 0, 'repeated sync does not repeat a notification')
  check(planMailNotificationPage(found.state, page([row('new', 1000, true)]), preferences, start + 3000).count === 0, 'read-flag update is not a new arrival')
  const readPage = planMailNotificationPage(first.state, page([row('read-first', 1000, true)]), preferences, start + 2000)
  check(readPage.count === 0 && planMailNotificationPage(readPage.state, page([row('read-first', 1000)]), preferences, start + 3000).count === 0, 'a later mark-unread does not turn an already seen message into new mail')
  check(planMailNotificationPage(first.state, page([row('restored', -1000)]), preferences, start + 2000).count === 0, 'old imported or restored identities are not new arrivals')
  check(planMailNotificationPage(first.state, page([row('future', 120_000)]), preferences, start + 2000).count === 0, 'far-future sender dates cannot fabricate new mail')
  check(planMailNotificationPage(first.state, page([{ key: 'missing-date', isRead: false }]), preferences, start + 2000).count === 0, 'undated mail fails conservatively')
  check(planMailNotificationPage(first.state, page([row('dup'), row('dup')]), preferences, start + 2000).count === 1, 'duplicate rows count once per page')
  check(planMailNotificationPage(found.state, page([row('another-at-same-time')]), preferences, start + 3000).count === 1, 'unseen message at the exact same timestamp is not lost')
  const empty = planMailNotificationPage(null, page([], 'external:empty', 'scope-empty', ''), preferences, start)
  check(planMailNotificationPage(empty.state, page([row('first-arrival')], 'external:empty', 'scope-empty', 'validity2'), preferences, start + 2000).count === 1, 'first arrival after a proven empty inbox is eligible, not rebaselined')
  for (const changed of [page([row('new')], 'external:other'), page([row('new')], 'external:fixture', 'replacement-credential'), page([row('new')], 'external:fixture', 'synthetic-scope', 'inbox:new-validity')]) {
    const result = planMailNotificationPage(first.state, changed, preferences, start + 2000)
    check(result.baseline && result.count === 0, 'new account/credential/UIDVALIDITY gets a silent independent baseline')
  }
  check(planMailNotificationPage(first.state, page([row('new')]), { ...preferences, activation: start + 1 }, start + 2000).baseline, 're-enabling resets baseline even with old persisted hashes')
  check(planMailNotificationPage(first.state, page(), preferences, start - 1).baseline, 'clock reversal resets rather than sending old mail')
  check(planMailNotificationPage(first.state, page([row('new')]), preferences, start + MAIL_NOTIFICATION_LIMITS.maxIdleMs + 1).baseline, 'long-disconnected snapshots rebaseline rather than flooding old mail')
  check(planMailNotificationPage({ version: 999 }, page(), preferences, start).baseline, 'corrupt state cannot create an alert storm')
  check(Object.keys(parseMailNotificationState({ version: 1, activation: start, sources: { private: { bad: true } } }, start).sources).length === 0, 'malformed persisted source entries are discarded')
  check(planMailNotificationPage(first.state, page(), { ...preferences, enabled: false }, start).count === 0, 'disabled pure planner creates no notification candidate')
  const many = planMailNotificationPage(first.state, page(Array.from({ length: 200 }, (_, n) => row('n' + n))), preferences, start + 2000)
  check(many.count === 150 && Object.values(many.state.sources).every(source => source.seen.length <= 200), 'page and per-source hash budgets remain bounded')
  let state: MailNotificationState = first.state
  for (let n = 0; n < 100; n++) state = planMailNotificationPage(state, page([], 's' + n, 'sc' + n), preferences, start + n).state
  check(Object.keys(state.sources).length === 64, 'source state has a hard 64-source cap')
  {
    const f = fixture(); f.prefs = { ...preferences, enabled: false }; f.controller.observe(page(), () => true)
    check(f.counts.reads === 0 && f.counts.writes === 0 && f.counts.scheduled.length === 0, 'disabled controller reads no state and schedules nothing')
  }
  {
    const f = fixture(); f.controller.observe(page(), () => false); f.controller.observe(page(), () => { throw new Error('secret') })
    check(!f.counts.reads && !f.counts.writes, 'false or throwing host guard stops before persistent state IO')
  }
  {
    const f = fixture(); f.controller.observe(page(), () => true); f.now = start + 2000
    f.controller.observe(page([row('new')]), () => true); f.controller.observe(page([row('new')]), () => true)
    check(f.counts.scheduled.length === 0 && f.timers.size === 1, 'debounce defers and merges instead of scheduling on every source event')
    await f.tick()
    check(f.counts.scheduled.length === 1 && f.counts.scheduled[0].body.includes('1 封'), 'duplicate first pages schedule exactly one best-effort notification')
    const payload = JSON.stringify(f.counts.scheduled)
    check(!payload.includes('known') && !payload.includes('new"') && !payload.includes('scope') && !payload.includes('验证码'), 'native payload contains only generic count text, not mail content or credentials')
    check(!f.counts.scheduled[0].silent, 'sound preference is respected')
    check(f.counts.statuses.some(text => text.includes('提交给系统') && text.includes('专注模式')), 'accepted schedule is not falsely called visible delivery or granted permission')
  }
  {
    const f = fixture(); f.prefs = { ...preferences, sound: false }
    f.controller.observe(page(), () => true); f.controller.observe(page([], 's2', 'sc2', ''), () => true); f.now = start + 2000
    f.controller.observe(page([row('a')]), () => true); f.controller.observe(page([row('b')], 's2', 'sc2', ''), () => true); await f.tick()
    check(f.counts.scheduled.length === 1 && f.counts.scheduled[0].body.includes('2 封') && f.counts.scheduled[0].silent, 'cross-account arrivals coalesce with the selected silent policy')
  }
  {
    const f = fixture(); f.controller.observe(page(), () => true); f.now = start + 2000; f.writeOK = false
    f.controller.observe(page([row('new')]), () => true); await f.tick()
    check(!f.counts.scheduled.length && f.counts.statuses.some(text => text.includes('去重状态未能保存')), 'failed state persistence blocks notification instead of risking repeated alerts')
  }
  {
    const f = fixture(); f.controller.observe(page(), () => true); f.now = start + 2000
    f.controller.observe(page([row('new')]), () => true); f.controller.discard(); await f.tick()
    check(!f.counts.scheduled.length && !f.timers.size, 'close/background discard clears pending native work')
  }
  {
    const f = fixture(); let alive = true; f.controller.observe(page(), () => true); f.now = start + 2000
    f.controller.observe(page([row('new')]), () => alive); alive = false; await f.tick()
    check(!f.counts.scheduled.length, 'stale credentials/page at debounce time discard late notification')
  }
  {
    const f = fixture(); f.controller.observe(page(), () => true); f.now = start + 2000
    f.controller.observe(page([row('new')]), () => true); f.prefs = { ...preferences, enabled: false, activation: start + 1 }; await f.tick()
    check(!f.counts.scheduled.length, 'disable/re-enable activation invalidates pending notifications')
  }
  {
    const f = fixture(); f.accepted = false; f.controller.observe(page(), () => true); f.now = start + 2000
    f.controller.observe(page([row('new')]), () => true); await f.tick(); f.controller.observe(page([row('new')]), () => true); await f.tick()
    check(f.counts.scheduled.length === 1 && f.counts.statuses.some(text => text.includes('未接受') && text.includes('不自动重发')), 'schedule rejection is disclosed without automatically replaying old messages')
  }
  Script.exit({ suite: 'mail-notification-offline', passed: checks.length, checks, realNotifications: 0, keychainAccesses: 0, storageAccesses: 0, realMailReads: 0, networkRequests: 0 })
}
main().catch(error => Script.exit({ suite: 'mail-notification-offline', failed: true, error: String(error), checksPassed: checks.length }))
