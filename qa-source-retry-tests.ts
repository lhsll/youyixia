// Offline only: fake timers, synthetic sources and typed errors. No mailbox,
// Keychain, Storage, network, SQLite or UI mount is touched.
import { Script } from 'scripting'
import { AggregateInboxEngine, AggregateSource, UnifiedMail, unifiedKey } from './aggregate-inbox'
import { classifySourceFailure, SourceRetryScheduler, SOURCE_RETRY_DELAYS_MS } from './mail-source-retry'
import type { SourceFailure, SourceRetryOutcome } from './mail-source-retry'
import { ExternalMailError } from './external-types'
import { MailTimeoutError } from './mail-network-retry'
import { SeekMailError } from './api'
// Module-load smoke check only: no native mount, account read or network.
import { junkCandidateAccounts } from './unified-ui'

const checks: string[] = []
function check(value: unknown, label: string) { if (!value) throw new Error('failed: ' + label); checks.push(label) }
function failure(sourceId: string, retryable = true): SourceFailure {
  return { sourceId, code: 'timeout', retryable, message: 'synthetic failure' }
}
function unified(sourceId: string, messageId: string, at: string): UnifiedMail {
  return {
    key: unifiedKey(sourceId, 'INBOX', messageId), sourceId, sourceKind: 'external', provider: 'imap',
    accountId: sourceId, accountLabel: sourceId, folderId: 'INBOX', messageId, receivedAt: at,
    isRead: false, isFlagged: false, subject: messageId, fromAddress: 'sender@example.com', snippet: '',
  }
}
function source(id: string, fetch: AggregateSource['fetch']): AggregateSource {
  return { id, kind: 'external', provider: 'imap', accountLabel: id, fetch }
}
type Timer = { at: number; fn: () => void }
class FakeTimers {
  private time = 0
  now = () => this.time
  private sequence = 0
  private timers = new Map<number, Timer>()
  setTimeout = (fn: () => void, delay: number) => {
    const id = ++this.sequence
    this.timers.set(id, { at: this.time + Math.max(0, delay), fn })
    return id as unknown as ReturnType<typeof setTimeout>
  }
  clearTimeout = (id: ReturnType<typeof setTimeout>) => { this.timers.delete(Number(id)) }
  advance(ms: number) {
    this.time += ms
    let guard = 0
    while (guard++ < 1000) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.time).sort((a, b) => a[1].at - b[1].at)
      if (!due.length) break
      const [id, timer] = due[0]
      this.timers.delete(id)
      timer.fn()
    }
  }
  count() { return this.timers.size }
}
async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve() }

async function main() {
  // Classification matrix.
  {
    const retry = (error: unknown) => classifySourceFailure(error).retryable
    check(retry(new MailTimeoutError('NET_TIMEOUT', 'synthetic')), 'typed NET_TIMEOUT is retryable')
    check(retry(new MailTimeoutError('TLS_TIMEOUT', 'synthetic')), 'typed TLS handshake timeout is retryable')
    check(retry(new MailTimeoutError('READ_TIMEOUT', 'synthetic')), 'typed READ_TIMEOUT is retryable')
    check(!retry(new MailTimeoutError('WRITE_TIMEOUT', 'synthetic')), 'WRITE_TIMEOUT is never replayed')
    check(!retry(new MailTimeoutError('NET_TIMEOUT', 'synthetic LOGIN reply timeout', 1, false)), 'attempts=1 non-retryable timeout (LOGIN reply) is never replayed')
    check(!retry(new MailTimeoutError('READ_TIMEOUT', 'synthetic absolute cap', 1, false)), 'attempts=1 non-retryable timeout (absolute read cap) is never replayed')
    check(retry(new MailTimeoutError('NET_TIMEOUT', 'synthetic exhausted transport timeout', 3, false)), 'transport-exhausted three-attempt timeout starts a new idle round')
    check(!retry(Object.assign(new MailTimeoutError('READ_TIMEOUT', 'synthetic'), { uncertain: true })), 'uncertain timeout is never replayed')
    for (const code of ['auth', 'permission', 'validation', 'protocol', 'too-large', 'cancelled'] as const) {
      check(!retry(new ExternalMailError(code, 'synthetic')), 'external ' + code + ' is never retried')
    }
    check(retry(new ExternalMailError('network', 'synthetic transient DNS', false, true)), 'explicitly transient external network read is retryable')
    check(!retry(new ExternalMailError('network', 'synthetic TLS certificate failure')), 'unmarked broad external network/TLS failures stay single-shot')
    check(!retry(new ExternalMailError('network', 'synthetic fatal certificate', false, false)), 'explicitly fatal external network/TLS failure stays single-shot')
    check(!retry(Object.assign(new ExternalMailError('unknown', 'synthetic'), { uncertain: true })), 'external uncertain result is never retried')
    check(retry(new SeekMailError('synthetic', 'timeout')), 'Seek timeout is retryable')
    check(retry(new SeekMailError('synthetic', 'network')), 'Seek network is retryable')
    check(retry(new SeekMailError('synthetic', 'server')), 'Seek server is retryable')
    check(retry(new SeekMailError('synthetic', 'rate_limit')), 'Seek rate limit is retryable')
    for (const code of ['auth', 'forbidden', 'validation', 'not_found', 'conflict', 'redirect', 'unknown'] as const) {
      check(!retry(new SeekMailError('synthetic', code)), 'Seek ' + code + ' is never retried')
    }
    check(!retry(new Error('untyped')), 'generic errors are never retried')
  }

  // Junk is optional: a source that failed to load/login is never a candidate,
  // while every healthy account in the current filter still is.
  {
    const accounts = [{ id: 'healthy' }, { id: 'login-failed' }, { id: 'other' }]
    const failed = ['external:login-failed']
    check(junkCandidateAccounts(accounts, 'all', failed).map(account => account.id).join(',') === 'healthy,other', 'Junk skips only the login-failed source and keeps healthy accounts')
    check(junkCandidateAccounts(accounts, 'external:login-failed', failed).length === 0, 'filtering to a failed source never starts Junk')
    check(junkCandidateAccounts(accounts, 'external:other', failed).map(account => account.id).join(',') === 'other', 'filtering to a healthy source keeps Junk candidates')
    check(junkCandidateAccounts(accounts, 'all', []).length === 3, 'without failures every account remains a Junk candidate')
    check(junkCandidateAccounts(accounts, 'all', ['login-failed']).length === 3, 'an unprefixed id cannot exclude the external source')
  }

  // 5s / 15s / 30s, only the failed source, exactly three reads, no fourth.
  {
    const timers = new FakeTimers()
    const calls: string[][] = []
    let failures = 0
    const scheduler = new SourceRetryScheduler({
      host: timers,
      onRetry: async ids => {
        calls.push(ids.slice())
        failures++
        return { attempted: ids.slice(), errors: ids.map(id => failure(id, true)) }
      },
    })
    scheduler.note([failure('a'), failure('b', false)])
    scheduler.setReady(true)
    check(timers.count() === 1, 'one timer armed for the retryable source')
    timers.advance(4999); await flush()
    check(calls.length === 0, 'no read before five seconds')
    timers.advance(1); await flush()
    check(calls.length === 1 && calls[0].join(',') === 'a', 'five-second retry touches only the failed source')
    timers.advance(14999); await flush()
    check(calls.length === 1, 'no read before the fifteen-second boundary')
    timers.advance(1); await flush()
    check(calls.length === 2, 'fifteen-second retry')
    timers.advance(29999); await flush()
    check(calls.length === 2, 'no read before the thirty-second boundary')
    timers.advance(1); await flush()
    check(calls.length === 3 && failures === 3, 'thirty-second retry is the third and last')
    check(timers.count() === 0, 'no fourth timer after three attempts')
    scheduler.note([failure('a', true)]); timers.advance(120000); await flush()
    check(calls.length === 3, 'repeated failure frames cannot resurrect an exhausted source')
    check(SOURCE_RETRY_DELAYS_MS.join(',') === '5000,15000,30000', 'fixed backoff table')
  }

  // Success removes the entry; other sources are untouched.
  {
    const timers = new FakeTimers()
    let calls = 0
    const scheduler = new SourceRetryScheduler({
      host: timers,
      onRetry: async ids => { calls++; return { attempted: ids.slice(), errors: [] } },
    })
    scheduler.note([failure('ok'), failure('other', false)])
    scheduler.setReady(true)
    timers.advance(5000); await flush()
    check(calls === 1 && timers.count() === 0, 'successful retry clears the schedule')
    timers.advance(120000); await flush()
    check(calls === 1, 'successful source is never re-read')
  }

  // Repeated progress frames do not postpone the due time.
  {
    const timers = new FakeTimers()
    let calls = 0
    const scheduler = new SourceRetryScheduler({
      host: timers,
      onRetry: async ids => { calls++; return { attempted: ids.slice(), errors: ids.map(id => failure(id)) } },
    })
    scheduler.note([failure('a')])
    scheduler.setReady(true)
    timers.advance(4000)
    scheduler.note([failure('a')])
    timers.advance(1000); await flush()
    check(calls === 1, 'same failure frame keeps the original five-second due time')
  }

  // Background pause keeps the due time; resume fires it when idle again.
  {
    const timers = new FakeTimers()
    let calls = 0
    const scheduler = new SourceRetryScheduler({
      host: timers,
      onRetry: async ids => { calls++; return { attempted: ids.slice(), errors: [] } },
    })
    scheduler.note([failure('a')])
    scheduler.setReady(true)
    timers.advance(2000)
    scheduler.setReady(false)
    check(timers.count() === 0, 'background/reader/pending pause clears the timer')
    timers.advance(10000)
    check(calls === 0, 'paused scheduler does not read in the background')
    scheduler.setReady(true)
    timers.advance(0); await flush()
    check(calls === 1, 'resume at an overdue source retries only once')
  }

  // Manual reset ignores an in-flight outcome and never rearms the old generation.
  {
    const timers = new FakeTimers()
    let calls = 0
    let release: (outcome: SourceRetryOutcome) => void = () => {}
    const gate = new Promise<SourceRetryOutcome>(resolve => { release = resolve })
    const scheduler = new SourceRetryScheduler({
      host: timers,
      onRetry: () => { calls++; return gate },
    })
    scheduler.note([failure('a')])
    scheduler.setReady(true)
    timers.advance(5000); await flush()
    check(calls === 1, 'retry started before manual reset')
    scheduler.reset()
    release({ attempted: ['a'], errors: [failure('a')] })
    await flush()
    timers.advance(120000); await flush()
    check(calls === 1 && timers.count() === 0, 'stale in-flight outcome cannot rearm after reset')
  }

  // Manual refresh can start a new generation while the old provider read is
  // still in flight. The old settle must not clear the new flight or its backoff.
  {
    const timers = new FakeTimers()
    let calls = 0
    let releaseFirst: (outcome: SourceRetryOutcome) => void = () => {}
    let releaseSecond: (outcome: SourceRetryOutcome) => void = () => {}
    const firstGate = new Promise<SourceRetryOutcome>(resolve => { releaseFirst = resolve })
    const secondGate = new Promise<SourceRetryOutcome>(resolve => { releaseSecond = resolve })
    const scheduler = new SourceRetryScheduler({
      host: timers,
      onRetry: () => { calls++; return calls === 1 ? firstGate : secondGate },
    })
    scheduler.note([failure('a')])
    scheduler.setReady(true)
    timers.advance(5000); await flush()
    check(calls === 1, 'old-generation retry started')
    scheduler.reset()
    scheduler.note([failure('a')])
    scheduler.setReady(true)
    timers.advance(5000); await flush()
    check(calls === 2, 'reset lets a new generation start its own retry while the old one is still in flight')
    releaseFirst({ attempted: ['a'], errors: [failure('a')] })
    await flush()
    check(calls === 2 && timers.count() === 0, 'old-generation settle cannot clear or rearm the new generation')
    releaseSecond({ attempted: ['a'], errors: [failure('a')] })
    await flush()
    timers.advance(14999); await flush()
    check(calls === 2, 'new generation keeps its own first-attempt backoff after the old settle')
    timers.advance(1); await flush()
    check(calls === 3, 'new generation schedules the next retry from its own attempt count')
    scheduler.dispose()
  }

  // Busy/null and thrown outcomes are treated as not attempted and rechecked soon.
  {
    const timers = new FakeTimers()
    let calls = 0
    const scheduler = new SourceRetryScheduler({
      host: timers,
      onRetry: async () => { calls++; return null },
    })
    scheduler.note([failure('a')])
    scheduler.setReady(true)
    timers.advance(5000); await flush()
    check(calls === 1, 'busy retry is requested once')
    timers.advance(999); await flush()
    check(calls === 1, 'busy retry waits before rechecking')
    timers.advance(1); await flush()
    check(calls === 2, 'busy retry rechecks after one second without consuming an attempt')
    scheduler.reset()
  }
  {
    const timers = new FakeTimers()
    let calls = 0
    const scheduler = new SourceRetryScheduler({
      host: timers,
      onRetry: async () => { calls++; throw new Error('synthetic callback failure') },
    })
    scheduler.note([failure('a')])
    scheduler.setReady(true)
    timers.advance(5000); await flush()
    timers.advance(1000); await flush()
    check(calls === 2, 'thrown retry callback is rechecked and does not crash the scheduler')
    scheduler.dispose()
  }

  // Aggregate engine: directed retry preserves cursor, emitted keys and healthy sources.
  {
    let aPage = 0
    const aCalls: Array<string | number | undefined> = []
    let bCalls = 0
    const a = source('A', async cursor => {
      aCalls.push(cursor)
      aPage++
      if (aPage === 1) return { items: [unified('A', 'a1', '2026-01-01T10:00:00Z')], nextCursor: 'a:1' }
      if (aPage === 2) throw new MailTimeoutError('NET_TIMEOUT', 'synthetic offline timeout')
      return { items: [unified('A', 'a2', '2026-01-01T08:00:00Z')] }
    })
    const b = source('B', async () => { bCalls++; return { items: [unified('B', 'b1', '2026-01-01T09:00:00Z')] } })
    const engine = new AggregateInboxEngine([a, b], 'all', 2)
    const first = await engine.loadPage()
    check(first.items.map(item => item.messageId).join(',') === 'a1,b1', 'first page merges healthy and initially successful sources')
    check(aCalls[0] === undefined && bCalls === 1, 'first page uses the initial cursor exactly once')
    const second = await engine.loadPage()
    check(second.errors.length === 1 && second.errors[0].sourceId === 'A' && second.errors[0].retryable, 'failure is structured and retryable')
    check(aCalls[1] === 'a:1', 'failed continuation keeps the advanced cursor')
    check(bCalls === 1, 'healthy source is not refetched for the failed continuation')
    const frames: Array<{ ids: string[]; syncing: string[] }> = []
    const retried = await engine.retryFailed(['A'], progress => frames.push({ ids: progress.items.map(item => item.messageId), syncing: progress.syncing.map(item => item.sourceId) }))
    check(!!retried && retried.attempted.join(',') === 'A', 'directed retry reports only the attempted source')
    check(aCalls[2] === 'a:1', 'directed retry resumes from the same cursor and does not skip a page')
    check(retried!.items.map(item => item.messageId).join(',') === 'a2', 'retried page is merged back into the same engine')
    check(bCalls === 1, 'healthy source is never re-read by directed retry')
    check(frames.some(frame => frame.syncing.includes('A')) && frames.some(frame => frame.ids.includes('a2')), 'retry progress reports syncing then merged items')
    const again = await engine.retryFailed(['A'])
    check(!!again && again.attempted.length === 0, 'a recovered source has no retry target')
  }

  // Non-retryable failures stay put and are not re-read.
  {
    const bad = source('bad', async () => { throw new ExternalMailError('auth', 'synthetic auth failure') })
    const engine = new AggregateInboxEngine([bad], 'all', 10)
    const page = await engine.loadPage()
    check(page.errors[0]?.sourceId === 'bad' && page.errors[0].retryable === false, 'auth failure is non-retryable')
    const retried = await engine.retryFailed(['bad'])
    check(!!retried && retried.attempted.length === 0, 'non-retryable failure is not re-read')
  }

  // Busy/disposed guards.
  {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const slow = source('slow', async () => { await gate; return { items: [unified('slow', 's1', '2026-01-01T10:00:00Z')] } })
    const engine = new AggregateInboxEngine([slow], 'all', 10)
    const loading = engine.loadPage()
    const busy = await engine.retryFailed(['slow'])
    check(busy === null, 'retry while a page fetch is in flight is rejected as not attempted')
    release()
    await loading
    engine.dispose()
    const disposed = await engine.retryFailed(['slow'])
    check(disposed === null, 'disposed engine rejects retry')
  }

  Script.exit({ passed: checks.length, checks, suite: 'source-retry-offline', liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realMailWrites: 0 })
}
main().catch(error => Script.exit({ error: error instanceof Error ? error.message : 'source-retry-offline-failed', passedBeforeFailure: checks.length, lastPassed: checks[checks.length - 1], liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, realMailWrites: 0 }))
