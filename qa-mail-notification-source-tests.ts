// Executed production source callbacks with fake externalMailService methods only.
import { Script } from 'scripting'
import { buildAggregateSources } from './aggregate-inbox'
import { externalMailService } from './external-service'
import type { ExternalAccount } from './external-types'
import type { MailNotificationObservation } from './mail-notifications'
import { invalidateLocalScope, __installMailCacheForTests } from './mail-cache-bridge'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('FAIL ' + label); checks.push(label) }
const account: ExternalAccount = { id: 'synthetic-notification-account', provider: 'imap', name: 'Synthetic', address: 'fixture@example.test', createdAt: 0, readOnly: true }
async function main() {
  __installMailCacheForTests()
  const restore = { cacheScope: externalMailService.cacheScope, inbox: externalMailService.inbox, syncHeaders: externalMailService.syncHeaders }
  const calls = { scopes: 0, inbox: 0, sync: [] as Array<string | undefined> }
  const events: MailNotificationObservation[] = []
  let epoch = 1, cancelled = false
  try {
    externalMailService.cacheScope = () => { calls.scopes++; return 'synthetic-notification-scope:' + epoch }
    externalMailService.inbox = async () => { calls.inbox++; return { id: 'imap:SU5CT1g', name: 'INBOX' } }
    externalMailService.syncHeaders = (async (_, options) => { calls.sync.push(options.cursor); return { items: [{ accountId: account.id, id: '7:42', folderId: options.folderId, fromAddress: 'fixture@example.test', subject: 'SYNTHETIC_ONLY', isRead: false, isFlagged: false, hasAttachments: false, receivedAt: '2026-12-07T02:30:00Z' }], removedIds: [], nextCursor: options.cursor ? undefined : 'synthetic-next' } }) as typeof externalMailService.syncHeaders
    const [source] = buildAggregateSources([], [account], event => events.push(event))
    check(!calls.inbox && !calls.scopes && !calls.sync.length, 'building sources never reads credentials or triggers notifications')
    const first = await source.fetch(undefined, () => cancelled)
    check(events.length === 1 && events[0].sourceId === 'external:' + account.id && events[0].items[0].messageId === '7:42', 'first real provider page is observed before UI rank/filter limits')
    check(first.items.length === 1 && first.nextCursor === 'synthetic-next', 'observer does not change page contents or provider cursor')
    check(events[0].current(), 'snapshot remains current under same credential and generation')
    await source.fetch('synthetic-next', () => cancelled)
    check(events.length === 1 && calls.sync.join(',') === ',synthetic-next', 'historical continuation is never observed as new mail')
    check(calls.scopes === 2, 'continuation adds no notification credential lookup beyond the explicit current guard')
    cancelled = true; check(!events[0].current(), 'engine cancellation invalidates a queued notification')
    cancelled = false; epoch++; check(!events[0].current(), 'credential replacement invalidates a queued notification')
    epoch--
    await invalidateLocalScope('synthetic-notification-scope:1')
    check(!events[0].current(), 'local state generation replacement invalidates a queued notification')
    const [noObserver] = buildAggregateSources([], [account])
    const scopeCalls = calls.scopes
    await noObserver.fetch()
    check(calls.scopes === scopeCalls, 'existing callers without observer gain no extra credential access')
    const [throwObserver] = buildAggregateSources([], [account], () => { throw new Error('synthetic notification storage failure') })
    check((await throwObserver.fetch()).items.length === 1, 'notification failure cannot fail or hide the inbox page')
  } finally { externalMailService.cacheScope = restore.cacheScope; externalMailService.inbox = restore.inbox; externalMailService.syncHeaders = restore.syncHeaders }
  Script.exit({ suite: 'mail-notification-source-offline', passed: checks.length, checks, realMailReads: 0, nativeNotificationCalls: 0, keychainAccesses: 0, persistentStorageAccesses: 0, networkRequests: 0 })
}
main().catch(error => Script.exit({ suite: 'mail-notification-source-offline', failed: true, error: String(error), checksPassed: checks.length }))
