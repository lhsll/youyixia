/**
 * Aggregate-source retry policy. This is deliberately separate from
 * mail-network-retry.ts: the transport layer retries a few typed timeouts inside
 * one read, while this layer waits for the inbox to become foreground-idle and
 * then re-reads only the sources that failed.
 *
 * A source fetch is always a read-only list/sync operation. Nothing in this
 * module can replay flags, moves or sends.
 */
import { SeekMailError } from './api'
import { ExternalMailError } from './external-types'
import { MailTimeoutError } from './mail-network-retry'

/** First wait, second wait, third wait. After the third result there is no fourth timer. */
export const SOURCE_RETRY_DELAYS_MS = [5000, 15000, 30000] as const
const DEFAULT_RECHECK_MS = 1000

export interface SourceFailureInfo {
  code: string
  retryable: boolean
  message: string
}
export interface SourceFailure extends SourceFailureInfo {
  sourceId: string
}

function info(code: string, retryable: boolean, error: unknown): SourceFailureInfo {
  const message = error instanceof Error && error.message ? error.message : '读取失败'
  return { code, retryable, message }
}

/**
 * Conservative structured classification. Never parse display text, raw native
 * errors, or the broad ExternalMailError('network') category to decide a replay.
 *
 * - A typed read timeout is safe only when it is not uncertain, is not a write
 *   timeout, and either the transport still marks it retryable or the transport
 *   already exhausted its three attempts. LOGIN reply timeouts and absolute read
 *   caps have attempts=1/retryable=false and stay single-shot.
 * - Plain ExternalMailError('network') is replayed only when the provider marked
 *   transientRead. Never infer TLS/DNS/route/closed from the message text.
 * - Auth, permission, validation, protocol, too-large and cancelled never retry.
 * - Seek uses the narrow explicit timeout/network/server/rate-limit codes; all other
 *   Seek codes fail closed.
 */
export function classifySourceFailure(error: unknown): SourceFailureInfo {
  if (error instanceof MailTimeoutError) {
    const safe = !error.uncertain && error.reason !== 'WRITE_TIMEOUT'
    // attempts>=3 is the deliberate new idle round after the transport's own
    // three attempts; attempts=1/retryable=false (LOGIN reply timeout or absolute
    // read cap) must never be replayed.
    return info('timeout', safe && (error.retryable || error.attempts >= 3), error)
  }
  if (error instanceof SeekMailError) {
    switch (error.code) {
      case 'timeout': return info('timeout', true, error)
      case 'network': return info('network', true, error)
      case 'server': return info('server', true, error)
      case 'rate_limit': return info('rate_limit', true, error)
      default: return info(error.code, false, error)
    }
  }
  if (error instanceof ExternalMailError) {
    if (error.uncertain) return info('uncertain', false, error)
    switch (error.code) {
      case 'auth':
      case 'permission':
      case 'validation':
      case 'protocol':
      case 'too-large':
      case 'cancelled':
        return info(error.code, false, error)
      case 'network':
        // The adapter/service marks only known transient read failures (DNS,
        // route, reset, Graph timeout/5xx). Fatal TLS certificate/protocol and
        // unclassified failures stay single-shot with transientRead=false.
        return info('network', error.transientRead === true, error)
      default:
        return info(error.code, false, error)
    }
  }
  return info('unknown', false, error)
}

export interface SourceRetryOutcome {
  /** Sources for which an actual read was attempted. */
  attempted: string[]
  /** Current failures after that read; a missing source means it recovered. */
  errors: SourceFailure[]
}
export interface SourceRetryHost {
  setTimeout: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void
  now: () => number
}
export interface SourceRetrySchedulerOptions {
  onRetry: (sourceIds: string[]) => Promise<SourceRetryOutcome | null> | SourceRetryOutcome | null
  host?: SourceRetryHost
  delays?: readonly number[]
  recheckMs?: number
}
interface Entry {
  failure: SourceFailure
  /** Number of retry reads already attempted in this refresh round. */
  attempts: number
  dueAt: number
}
const nativeHost: SourceRetryHost = {
  setTimeout: (handler, delayMs) => setTimeout(handler, delayMs),
  clearTimeout: timer => clearTimeout(timer),
  now: () => Date.now(),
}

/**
 * Owns one timer at a time, per source attempt counts, and stale-generation
 * guards. The view still owns the readiness policy (foreground, idle, no reader)
 * and calls setReady(); this class never starts a read while ready is false.
 */
export class SourceRetryScheduler {
  private readonly entries = new Map<string, Entry>()
  private readonly inFlight = new Set<string>()
  private readonly exhausted = new Set<string>()
  private readonly host: SourceRetryHost
  private readonly delays: readonly number[]
  private readonly recheckMs: number
  private readonly onRetry: SourceRetrySchedulerOptions['onRetry']
  private timer: ReturnType<typeof setTimeout> | undefined
  private ready = false
  private disposed = false
  private running = false
  private generation = 0

  constructor(options: SourceRetrySchedulerOptions) {
    this.onRetry = options.onRetry
    this.host = options.host || nativeHost
    this.delays = options.delays && options.delays.length ? options.delays : SOURCE_RETRY_DELAYS_MS
    this.recheckMs = Math.max(0, options.recheckMs === undefined ? DEFAULT_RECHECK_MS : options.recheckMs)
  }

  isReady(): boolean { return this.ready && !this.disposed }

  /**
   * Reconcile the current aggregate failures. Repeated progress frames with the
   * same failure keep their attempt count; a new failure starts at 5s. A source
   * absent from the list recovered and is removed.
   */
  note(failures: SourceFailure[]): void {
    if (this.disposed) return
    const seen = new Set<string>()
    for (const failure of failures) {
      seen.add(failure.sourceId)
      if (this.inFlight.has(failure.sourceId)) continue
      if (!failure.retryable) { this.entries.delete(failure.sourceId); this.exhausted.delete(failure.sourceId); continue }
      if (this.exhausted.has(failure.sourceId)) continue
      const existing = this.entries.get(failure.sourceId)
      if (existing) { existing.failure = failure; continue }
      this.entries.set(failure.sourceId, {
        failure,
        attempts: 0,
        dueAt: this.host.now() + this.delays[0],
      })
    }
    for (const sourceId of [...this.entries.keys()]) {
      if (!seen.has(sourceId) && !this.inFlight.has(sourceId)) this.entries.delete(sourceId)
    }
    for (const sourceId of [...this.exhausted]) if (!seen.has(sourceId)) this.exhausted.delete(sourceId)
    this.rearm()
  }

  /** Pause on background / reader / pending UI; pending due times survive. */
  setReady(ready: boolean): void {
    if (this.disposed || this.ready === ready) return
    this.ready = ready
    if (!ready) { this.clearTimer(); return }
    this.rearm()
  }

  /** Manual refresh or credential/scope replacement. Stale outcomes are ignored. */
  reset(): void {
    this.generation++
    this.clearTimer()
    this.entries.clear()
    this.exhausted.clear()
    this.inFlight.clear()
    this.running = false
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.ready = false
    this.reset()
  }

  private clearTimer(): void {
    if (this.timer !== undefined) { this.host.clearTimeout(this.timer); this.timer = undefined }
  }

  private rearm(): void {
    if (this.disposed || !this.ready || this.running) return
    this.clearTimer()
    const now = this.host.now()
    let next: number | undefined
    for (const entry of this.entries.values()) {
      if (entry.attempts >= this.delays.length) continue
      if (next === undefined || entry.dueAt < next) next = entry.dueAt
    }
    if (next === undefined) return
    this.timer = this.host.setTimeout(() => {
      this.timer = undefined
      this.fire()
    }, Math.max(0, next - now))
  }

  private fire(): void {
    if (this.disposed || !this.ready || this.running) return
    const now = this.host.now()
    const due = [...this.entries.entries()]
      .filter(([, entry]) => entry.attempts < this.delays.length && entry.dueAt <= now && !this.inFlight.has(entry.failure.sourceId))
      .sort((a, b) => a[1].dueAt - b[1].dueAt || a[0].localeCompare(b[0]))
      .map(([sourceId]) => sourceId)
    if (!due.length) { this.rearm(); return }

    this.running = true
    const generation = this.generation
    for (const sourceId of due) this.inFlight.add(sourceId)
    const settle = (outcome: SourceRetryOutcome | null | undefined) => {
      if (generation !== this.generation) return
      this.applyOutcome(due, outcome)
    }
    Promise.resolve()
      .then(() => this.onRetry(due))
      .then(settle, () => { if (generation === this.generation) this.defer(due) })
      .finally(() => {
        // A reset/dispose already cleared this generation's state.
        if (generation !== this.generation) return
        for (const sourceId of due) this.inFlight.delete(sourceId)
        this.running = false
        this.rearm()
      })
  }

  private defer(sourceIds: string[]): void {
    const now = this.host.now()
    for (const sourceId of sourceIds) {
      const entry = this.entries.get(sourceId)
      if (entry) entry.dueAt = now + this.recheckMs
    }
  }

  private applyOutcome(due: string[], outcome: SourceRetryOutcome | null | undefined): void {
    if (!outcome) { this.defer(due); return }
    const attempted = new Set(outcome.attempted)
    const errors = new Map(outcome.errors.map(error => [error.sourceId, error]))
    const now = this.host.now()
    for (const sourceId of due) {
      if (!attempted.has(sourceId)) { const entry = this.entries.get(sourceId); if (entry) entry.dueAt = now + this.recheckMs; continue }
      const failure = errors.get(sourceId)
      if (!failure) { this.entries.delete(sourceId); this.exhausted.delete(sourceId); continue }
      if (!failure.retryable) { this.entries.delete(sourceId); this.exhausted.delete(sourceId); continue }
      const entry = this.entries.get(sourceId)
      if (!entry) continue
      entry.failure = failure
      entry.attempts++
      if (entry.attempts >= this.delays.length) {
        this.entries.delete(sourceId)
        // Keep the source exhausted for this round so repeated progress/error
        // frames cannot silently start a fourth sequence.
        this.exhausted.add(sourceId)
      } else {
        entry.dueAt = now + this.delays[entry.attempts]
      }
    }
  }
}
