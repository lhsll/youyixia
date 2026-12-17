import { ExternalMailError } from './external-types'

// Structured, fixed diagnostics only. Never decide to replay from display text,
// a raw native error, or the broad `network` category.
export type MailTimeoutReason = 'NET_TIMEOUT' | 'TLS_TIMEOUT' | 'READ_TIMEOUT' | 'WRITE_TIMEOUT'
export class MailTimeoutError extends ExternalMailError {
  constructor(public readonly reason: MailTimeoutReason, message: string, public readonly attempts = 1, public readonly retryable = reason !== 'WRITE_TIMEOUT') { super('network', message); this.name = 'MailTimeoutError' }
}
export interface ImapReadRetryOptions {
  isCancelled?: () => boolean
  assertCurrent?: () => void
  onRetry?: (nextAttempt: number, delayMs: number) => void
  onAttempt?: (attempt: number) => void
}
const BACKOFF_MS = [1000, 2000] as const
let sleep = (delay: number) => new Promise<void>(resolve => setTimeout(resolve, delay))
// Offline tests inject a virtual clock; production never changes this hook.
export function __setMailRetryTestHooks(hooks: { sleep: (delay: number) => Promise<void> }): () => void {
  const previous = sleep; sleep = hooks.sleep
  return () => { sleep = previous }
}
function check(options: ImapReadRetryOptions) {
  if (options.isCancelled?.()) throw new ExternalMailError('cancelled', '已取消邮箱读取或连接验证。')
  options.assertCurrent?.()
}
/** Opt-in only: read-only IMAP operations / account verification, never writes.
 * Each action must close its old connection before rejecting. At most three
 * attempts; write callback timeouts, absolute read caps, and explicit
 * auth/cert/protocol/permission/unknown outcomes fail closed.
 * Default adapter.verify remains single-shot for explicitly one-shot diagnostics.
 */
export async function withImapReadRetry<T>(action: () => Promise<T>, options: ImapReadRetryOptions = {}): Promise<T> {
  const wait = sleep
  for (let attempt = 0; ; attempt++) {
    check(options)
    options.onAttempt?.(attempt + 1)
    try {
      const result = await action()
      check(options)
      return result
    } catch (error) {
      check(options)
      if (!(error instanceof MailTimeoutError) || error.code !== 'network' || error.uncertain || !error.retryable || error.attempts !== 1) throw error
      // Preserve fixed metadata, but never let an outer wrapper multiply retries.
      if (attempt >= BACKOFF_MS.length) throw new MailTimeoutError(error.reason, `邮箱连接或读取超时（${error.reason}），已自动重试 2 次（共 3 次尝试），仍未完成。请检查当前网络能否访问邮箱服务器后再试。`, attempt + 1, false)
      const delay = BACKOFF_MS[attempt]
      options.onRetry?.(attempt + 2, delay)
      await wait(delay)
      // Cancellation / credential replacement during backoff prevents opening
      // another socket. The wait is bounded to at most two seconds.
      check(options)
    }
  }
}
