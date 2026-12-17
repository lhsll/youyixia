// Real production activity and adapter, injected IO only. No real mail, storage, or credentials.
import { Script } from 'scripting'
import { InboxActionActivity } from './inbox-action-activity'
import { InboxActionGate, InboxActionError, bindSeekActionPorts } from './inbox-actions'
import type { InboxActionPorts } from './inbox-actions'
import { seekUnified, externalUnified } from './aggregate-inbox'
import { SeekMailError } from './api'
import { microsoftAdapter, __setMicrosoftTestHooks } from './external-microsoft'
import { FakeMailClock } from './qa-mail-clock'
import { ExternalMailError } from './external-types'
import type { Mail } from './api'
import type { ExternalAccount, ProviderSession } from './external-types'
const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
const full: Mail = { id: 7, mailboxId: 1, fromAddress: 'fixture@example.com', subject: 'Offline', isRead: false, isFlagged: true }
const first = seekUnified(full, [{ id: 1, address: 'one@example.com' }])
const other = seekUnified({ ...full, mailboxId: 2 }, [{ id: 2, address: 'two@example.com' }])
const account: ExternalAccount = { id: 'a'.repeat(32), provider: 'microsoft', address: 'fixture@example.com', name: 'Offline', clientId: '12345678-1234-1234-1234-123456789abc', readOnly: false, createdAt: 1 }
const external = externalUnified(account, { id: 'message/id', folderId: 'source-id', fromAddress: 'fixture@example.com', subject: 'Offline', isRead: false, isFlagged: false, hasAttachments: false })
function ports(overrides: Partial<InboxActionPorts> = {}): InboxActionPorts { return { getSeek: async () => ({ ...full }), readSeek: async () => {}, listSeekFolders: async () => [{ id: 11, name: '归档' }], createSeekFolder: async () => ({ id: 11, name: '归档' }), moveSeek: async () => {}, deleteSeek: async () => {}, moveExternal: async () => {}, ...overrides } }
function response(status: number, data: unknown) { return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => data } }
async function graphCase(target: 'archive' | 'trash', scenario: 'ok' | 'bad-source' | 'bad-target' | 'denied-source' | 'denied-target' | 'guard' | 'unknown-move', sourceFirst = false) {
  const clock = new FakeMailClock(); const starts: Array<{ kind: string; time: number }> = []
  let posts = 0, guards = 0, done = false, error: unknown
  const restore = __setMicrosoftTestHooks({ now: () => clock.now(), fetch: ((url: string, init: any) => {
    const kind = init.method === 'POST' ? 'move' : url.includes('/mailFolders/') ? 'target' : 'source'
    starts.push({ kind, time: clock.now() })
    if (kind === 'move') { posts++; if (scenario === 'unknown-move') return Promise.reject(new Error('raw private response')) }
    const denied = scenario === 'denied-source' && kind === 'source' || scenario === 'denied-target' && kind === 'target'
    const data = kind === 'target' ? { id: scenario === 'bad-target' ? 'source-id' : 'destination-id' } : kind === 'source' ? { id: 'message/id', parentFolderId: scenario === 'bad-source' ? 'wrong-source' : 'source-id' } : { id: 'moved-id', parentFolderId: 'destination-id' }
    return new Promise(resolve => clock.setTimeout(() => resolve(response(denied ? 403 : kind === 'move' ? 201 : 200, data)), kind === 'move' ? 10 : (kind === 'source') === sourceFirst ? 100 : 300))
  }) as any })
  const session: ProviderSession = { account, secret: { accessToken: 'offline-token' }, saveSecret: () => { throw new Error('unexpected token write') } }
  const flight = microsoftAdapter.moveSpecial!(session, 'source-id', 'message/id', target, () => { guards++; if (scenario === 'guard') throw new ExternalMailError('auth', '账户已变化') }).catch(caught => { error = caught }).finally(() => { done = true })
  try {
    await clock.runUntil(() => done); await flight
    check(clock.pendingCount === 0, `${target}/${scenario}/${sourceFirst}: all preflight reads settle before operation releases`)
    await clock.runUntil(() => clock.pendingCount === 0)
    check(starts.filter(call => call.kind !== 'move').length === 2 && starts.filter(call => call.kind !== 'move').every(call => call.time === 0), `${target}/${scenario}/${sourceFirst}: both independent reads start together`)
    if (scenario === 'ok') { check(!error && posts === 1 && guards === 1, `${target}/${sourceFirst}: move succeeds exactly once after account guard`); check(starts.find(call => call.kind === 'move')?.time === 300, `${target}/${sourceFirst}: no move until slower preflight passes`) }
    else if (scenario === 'unknown-move') { check(error instanceof ExternalMailError && error.uncertain && posts === 1, `${target}: ambiguous move is not retried`); check(error instanceof Error && !error.message.includes('private'), `${target}: raw network error stays private`) }
    else check(error instanceof ExternalMailError && !error.uncertain && posts === 0, `${target}/${scenario}: failed preflight or guard prevents every write`)
  } finally { restore() }
}
async function main() {
  const prep = new InboxActionActivity()
  check(!prep.prepare(first.key), 'unclaimed archive cannot enter preparation')
  check(prep.claim(first.key) && prep.prepare(first.key), 'archive preparation claims before first-use confirmation')
  check(!prep.confirming() && prep.claim(other.key), 'slow archive preparation does not freeze other mail')
  prep.release(other.key)
  check(prep.beginConfirmation(first.key) && prep.confirming() && !prep.claim(other.key), 'only actual creation dialog blocks overlapping confirmation')
  prep.endConfirmation(first.key)
  check(!prep.confirming() && prep.anyPreparing(), 'dismissed dialog releases global screen while preparation continues')
  check(prep.preparing(first.key) && prep.preparingCount() === 1 && !prep.pending(first.key) && prep.pendingCount() === 0, 'preparation is not a submitted request')
  check(prep.presentation([first], 'all')[0] === first, 'preparation never hides the original row')
  check(prep.hydrate([first], [], new Set([first.sourceId]))[0] === first, 'refresh retains preparing archive header before any write')
  prep.release(first.key)
  check(!prep.confirming() && prep.preparingCount() === 0 && prep.presentation([first], 'all')[0] === first, 'cancelled first-use archive clears preparation but preserves mail')
  prep.claim(first.key, true); prep.prepare(first.key); prep.submit(first.key)
  check(prep.preparingCount() === 0 && prep.pendingCount() === 1 && !prep.confirming(), 'prepared submission transitions to pending exactly once')
  prep.release(first.key)
  const activity = new InboxActionActivity()
  check(activity.claim(first.key, true), 'delete claims synchronously before showing confirmation')
  check(activity.confirming() && !activity.pending(first.key) && !activity.anyPending(), 'confirmation never starts network spinner')
  check(!activity.claim(first.key) && !activity.claim(other.key, true), 'duplicate taps and overlapping confirmation dialogs are refused')
  check(activity.project([first])[0] === first, 'unconfirmed action never removes or changes mail')
  activity.release(first.key)
  check(!activity.claimed(first.key) && !activity.confirming() && activity.project([first]).length === 1, 'cancel clears confirmation without row loss')
  check(!activity.submit(first.key), 'unclaimed action cannot enter submitted state')
  check(activity.claim(first.key, true) && activity.submit(first.key), 'confirmation acceptance submits exact claimed key')
  check(!activity.confirming() && activity.pending(first.key), 'network activity starts only after confirmation')
  check(activity.claim(other.key) && activity.submit(other.key), 'another mail may proceed while first server response is pending')
  check(!activity.claim(first.key), 'same pending mail cannot be submitted again')
  activity.release(other.key)
  check(activity.pending(first.key) && !activity.pending(other.key), 'settling one mail never clears another pending spinner')
  check(activity.project([first])[0] === first, 'pending submission does not optimistically claim success')
  activity.commitRead(first.key)
  const readProjection = activity.project([first, other])
  check(readProjection[0].isRead && readProjection[0].seekMail?.isRead && readProjection[0].isFlagged, 'confirmed read completion projects flags without losing star')
  check(!readProjection[1].isRead && !first.isRead, 'read projection is immutable and exact-account only')
  activity.readerUpdated(first.key)
  check(activity.project([first])[0].isRead, 'late reader callback cannot undo completion while pending')
  activity.release(first.key); activity.readerUpdated(first.key)
  check(!activity.project([first])[0].isRead, 'later deliberate read/unread changes are not pinned forever')
  activity.commitRemoval(first.key)
  check(activity.project([first, other]).map(item => item.key).join() === other.key, 'late page and cached search cannot resurrect removed exact key')
  check(activity.project([]).length === 0, 'projection never appends absent stale mail')
  activity.beginRefresh()
  check(activity.project([first]).length === 0, 'refresh cannot revoke an acknowledged removal with stale cache data')
  activity.claim(first.key); activity.submit(first.key); activity.beginRefresh()
  check(activity.pending(first.key), 'refresh never releases in-flight duplicate protection')
  activity.release(first.key)
  const gate = new InboxActionGate(), failureActivity = new InboxActionActivity()
  failureActivity.claim(first.key); failureActivity.submit(first.key)
  let caught: unknown, writes = 0
  try { await gate.run(first, 'delete', [], ports({ deleteSeek: async () => { writes++; throw new SeekMailError('offline network failure', 'network') } })) } catch (error) { caught = error } finally { failureActivity.release(first.key) }
  check(caught instanceof InboxActionError && caught.uncertain && gate.locked(first.key), 'uncertain server result retains per-key manual verification lock')
  check(writes === 1 && failureActivity.project([first])[0] === first && !failureActivity.pending(first.key), 'failed operation clears spinner without hiding mail or retrying')
  const concurrent = new InboxActionGate(); let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const wait = concurrent.run(first, 'delete', [], ports({ getSeek: async () => { await barrier; return full } }))
  const second = await concurrent.run(external, 'complete', [account], ports())
  check(concurrent.busy(first.key) && second.kind === 'removed', 'actual production gate permits independent mail completion before slow first action')
  release(); await wait
  check(!concurrent.busy(first.key), 'slow first gate releases only after its real response')
  for (const stage of ['before-read', 'after-read', 'after-write', 'readback'] as const) {
    let credential = 'first-account', reads = 0, mutations = 0, error: unknown
    const boundaryGate = new InboxActionGate()
    const bound = bindSeekActionPorts(ports({
      getSeek: async () => { reads++; if (stage === 'after-read' || stage === 'readback' && reads === 3) credential = 'different-account'; return { ...full, folderId: reads === 3 ? 11 : undefined } },
      moveSeek: async () => { mutations++; if (stage === 'after-write') credential = 'different-account' },
    }), () => credential)
    if (stage === 'before-read') credential = 'different-account'
    try { await boundaryGate.run(first, 'complete', [], bound) } catch (caught) { error = caught }
    const afterWrite = stage === 'after-write' || stage === 'readback'
    check(error instanceof InboxActionError && error.uncertain === afterWrite, `${stage}: credential changes retain correct write certainty`)
    check(mutations === (afterWrite ? 1 : 0), `${stage}: credential switch cannot submit a write to replacement account`)
    check(boundaryGate.locked(first.key) === afterWrite, `${stage}: only already-submitted writes need manual outcome verification`)
  }
  for (const target of ['archive', 'trash'] as const) {
    await graphCase(target, 'ok'); await graphCase(target, 'ok', true)
    for (const scenario of ['bad-source', 'bad-target', 'denied-source', 'denied-target', 'guard', 'unknown-move'] as const) await graphCase(target, scenario)
  }
  Script.exit({ suite: 'mail-action-activity', passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, smtpSends: 0 })
}
main()
