// Offline only: production activity + gate, held IO. No native stores or real mail.
import { Script } from 'scripting'
import { InboxActionActivity } from './inbox-action-activity'
import { InboxActionGate, InboxActionError } from './inbox-actions'
import type { InboxActionPorts } from './inbox-actions'
import { seekUnified } from './aggregate-inbox'
import type { Mail } from './api'
import { SeekMailError } from './api'
let assertions = 0
function check(value: unknown, name: string) { if (!value) throw new Error(name); assertions++ }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
const raw: Mail = { id: 7, mailboxId: 1, fromAddress: 'synthetic@example.test', subject: 'Held response', isRead: false, isFlagged: true, receivedAt: '2026-12-06T08:00:00Z' }
const first = seekUnified(raw, [])
const second = seekUnified({ ...raw, id: 8, receivedAt: '2026-12-06T07:00:00Z' }, [])
const otherAccount = seekUnified({ ...raw, mailboxId: 2 }, [])
const sourceA = new Map([[first.sourceId, 'credential-A'], [otherAccount.sourceId, 'credential-A']])
const ports = (patch: Partial<InboxActionPorts> = {}): InboxActionPorts => ({ getSeek: async () => ({ ...raw }), readSeek: async () => {}, listSeekFolders: async () => [{ id: 11, name: '归档' }], createSeekFolder: async () => ({ id: 11, name: '归档' }), moveSeek: async () => {}, deleteSeek: async () => {}, moveExternal: async () => {}, ...patch })
async function main() {
  const activity = new InboxActionActivity(); activity.setSourceScopes(sourceA)
  const canonical = [first, second, otherAccount]
  check(!activity.stage(first.key, 'remove') && activity.pendingCount() === 0, 'unsubmitted mail cannot be staged')
  check(activity.claim(first.key, true), 'confirmation claims synchronously')
  check(activity.presentation(canonical, 'all').length === 3 && !activity.anyPending(), 'confirmation does not hide a row or show server activity')
  activity.release(first.key)
  check(activity.presentation(canonical, 'all')[0] === first, 'cancel leaves exact original header')
  activity.claim(first.key, true); activity.submit(first.key); activity.stage(first.key, 'remove')
  check(activity.presentation(canonical, 'all').map(item => item.key).join() === [second.key, otherAccount.key].join(), 'delete is visually removed immediately after accepted confirmation')
  check(activity.project(canonical)[0] === first && canonical[0] === first, 'pending display never erases or mutates canonical state')
  check(activity.pendingCount() === 1 && !activity.submit(first.key), 'one pending entry cannot be double-counted or restaged by duplicate submit')
  check(activity.presentation(canonical, 'starred').every(item => item.key !== first.key), 'changing mode cannot reveal pending delete')
  check(activity.presentation(activity.project([first]), 'all').length === 0, 'late cache/search header cannot reveal a staged deletion')
  check(activity.claim(second.key) && activity.submit(second.key) && activity.stage(second.key, 'read'), 'another mail can proceed while the first is held')
  check(activity.pendingCount() === 2, 'pending count comes from the same state that drives display')
  check(activity.presentation(canonical, 'all').some(item => item.key === second.key), 'Seek mark-read stays in all mail while pending')
  check(activity.presentation(canonical, 'unread').every(item => item.key !== first.key && item.key !== second.key), 'unread hides pending deletion and pending mark-read')
  check(!second.isRead && activity.project([second])[0] === second, 'pending mark-read is not falsely committed')
  const newer = { ...first, subject: 'Latest header', isFlagged: false }
  const hydrated = activity.hydrate(canonical, [newer], new Set([first.sourceId]))
  check(hydrated.length === 2 && hydrated.find(item => item.key === first.key) === newer && hydrated.some(item => item.key === second.key), 'cache hydration preserves missing pending headers but newer incoming metadata wins')
  check(!hydrated.some(item => item.key === otherAccount.key), 'cache hydration never pins a row from an excluded source')
  activity.beginRefresh()
  check(activity.pendingCount() === 2 && activity.presentation(hydrated, 'unread').length === 0, 'refresh cannot clear the pending effects or counts')
  activity.release(first.key)
  check(activity.pendingCount() === 1 && activity.presentation(hydrated, 'all').find(item => item.key === first.key) === newer, 'failure restores the row immediately and retains refreshed flags')
  check(activity.presentation(hydrated, 'unread').find(item => item.key === first.key) === newer, 'failure restores the row in unread without relabeling server state')
  check(activity.recover([], first, false).length === 0, 'a stale account/filter cannot receive a rollback snapshot')
  check(activity.recover([newer], first, true)[0] === newer, 'rollback never overwrites a newer header')
  const recovered = activity.recover([second], first, true)
  check(recovered.length === 2 && recovered[0] === first, 'a missing failed snapshot is restored in chronological position')
  activity.release(second.key)
  activity.claim(first.key); activity.submit(first.key); activity.stage(first.key, 'remove'); activity.commitRemoval(first.key); activity.release(first.key)
  activity.beginRefresh()
  check(activity.project([first, otherAccount]).length === 1 && activity.project([first, otherAccount])[0] === otherAccount, 'acknowledged tombstone survives refresh and keeps other-account same numeric ID')
  check(activity.recover([], first, true).length === 0, 'rollback cannot resurrect a confirmed successful deletion')

  const scoped = new InboxActionActivity(); scoped.setSourceScopes(sourceA)
  scoped.claim(first.key); scoped.submit(first.key); scoped.stage(first.key, 'remove')
  scoped.setSourceScopes(new Map([[first.sourceId, 'credential-B']]))
  check(scoped.pendingCount() === 1 && !scoped.claimed(first.key) && scoped.presentation([first], 'all').length === 1, 'replacement credential does not inherit hidden row but old in-flight count remains honest')
  check(!scoped.claim(first.key) && scoped.inflight(first.key), 'reconnect cannot overlap another write of the same source key')
  scoped.release(first.key, 'credential-A')
  scoped.claim(first.key); scoped.submit(first.key); scoped.stage(first.key, 'read')
  scoped.release(first.key, 'credential-A')
  check(scoped.pendingCount() === 1 && scoped.pending(first.key), 'old credential finally cannot release replacement credential action')
  scoped.release(first.key, 'credential-B')
  check(scoped.pendingCount() === 0, 'replacement credential releases independently')
  scoped.commitRemoval(first.key, 'credential-A')
  check(scoped.project([first])[0] === first, 'old credential ACK does not remove a replacement account same key')
  scoped.setSourceScopes(sourceA)
  check(scoped.project([first]).length === 0, 'returning to original credential retains its late ACK tombstone')
  scoped.markUncertain(second.key, 'credential-A')
  scoped.setSourceScopes(new Map([[first.sourceId, 'credential-B']]))
  check(scoped.uncertain(second.key) && scoped.uncertainScope(second.key) === 'credential-A', 'unknown result remains verifiable against its original connection after reconnect')
  scoped.acknowledge(second.key)
  check(!scoped.uncertain(second.key), 'explicit verification releases the cross-connection uncertain barrier')

  const held = deferred<Mail>(), gate = new InboxActionGate(), pending = new InboxActionActivity()
  pending.setSourceScopes(sourceA); pending.claim(first.key); pending.submit(first.key); pending.stage(first.key, 'remove')
  let writes = 0, finished = false
  const flight = gate.run(first, 'delete', [], ports({ getSeek: () => held.promise, deleteSeek: async () => { writes++ } })).then(result => { finished = true; if (result.kind === 'removed') pending.commitRemoval(first.key) }).finally(() => pending.release(first.key))
  check(!finished && gate.busy(first.key) && pending.presentation([first], 'all').length === 0 && writes === 0, 'row feedback is independent of even a held preflight, before any server write')
  held.resolve(raw); await flight
  check(finished && writes === 1 && pending.pendingCount() === 0 && pending.project([first]).length === 0, 'ACK changes the temporary hide into confirmed removal exactly once')

  const failed = new InboxActionActivity(), failedGate = new InboxActionGate(), writeGate = deferred<void>()
  failed.setSourceScopes(sourceA); failed.claim(first.key); failed.submit(first.key); failed.stage(first.key, 'remove')
  let failure: unknown, attempts = 0, started = deferred<void>()
  const failedFlight = failedGate.run(first, 'delete', [], ports({ deleteSeek: async () => { attempts++; started.resolve(); await writeGate.promise; throw new SeekMailError('Synthetic timeout', 'timeout') } })).catch(error => { failure = error }).finally(() => failed.release(first.key))
  await started.promise
  check(failed.presentation([first], 'all').length === 0 && failed.pendingCount() === 1, 'temporary hide persists while write result is unknown')
  writeGate.resolve(); await failedFlight
  check(failure instanceof InboxActionError && failure.uncertain && failedGate.locked(first.key), 'unknown write still locks for explicit provider verification')
  check(failed.presentation([first], 'all')[0] === first && failed.pendingCount() === 0 && attempts === 1, 'unknown failure restores presentation without replaying the write')
  let duplicate: unknown
  try { await failedGate.run(first, 'delete', [], ports({ deleteSeek: async () => { attempts++ } })) } catch (error) { duplicate = error }
  check(duplicate instanceof InboxActionError && attempts === 1, 'restored uncertain row cannot repeat the server write')
  Script.exit({ suite: 'swipe-feedback', passed: true, assertions, classification: 'held synthetic IO; not native swipe FPS or real-mail mutations', liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
main().catch(error => Script.exit({ suite: 'swipe-feedback', passed: false, assertions, failure: error instanceof Error ? error.message : 'failed' }))
