/** Bounded read concurrency. Interactive work (one-tap mail actions) overtakes
 *  page reads, which overtake queued backfill. Nothing here writes: priority
 *  only decides who takes the next free slot, never how many slots exist. */
export type MailReadPriority = 'interactive' | 'page' | 'backfill'
const RANK: Record<MailReadPriority, number> = { interactive: 0, page: 1, backfill: 2 }
export class MailReadScheduler {
  private active = 0
  private byAccount = new Map<string, number>()
  private queue: Array<{ account: string; priority: MailReadPriority; run: () => void }> = []
  constructor(private readonly globalLimit = 4, private readonly accountLimit = 2) {}
  run<T>(account: string, task: () => Promise<T>, priority: MailReadPriority | boolean = 'page'): Promise<T> {
    // Boolean stays accepted for the existing offset>0 backfill call sites.
    const level: MailReadPriority = priority === true ? 'backfill' : priority === false ? 'page' : priority
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ account, priority: level, run: () => {
        this.active++; this.byAccount.set(account, (this.byAccount.get(account) || 0) + 1)
        Promise.resolve().then(task).then(resolve, reject).finally(() => {
          this.active--; const remaining = (this.byAccount.get(account) || 1) - 1
          if (remaining) this.byAccount.set(account, remaining); else this.byAccount.delete(account)
          this.drain()
        })
      } })
      this.drain()
    })
  }
  private drain() {
    while (this.active < this.globalLimit) {
      // Highest priority first, then queue order. A queued action cannot be
      // overtaken by a later page read for the same account when a slot frees.
      let index = -1; let rank = Number.POSITIVE_INFINITY
      for (let i = 0; i < this.queue.length; i++) {
        const job = this.queue[i]
        if ((this.byAccount.get(job.account) || 0) >= this.accountLimit) continue
        const jobRank = RANK[job.priority]
        if (jobRank < rank) { rank = jobRank; index = i }
      }
      if (index < 0) break
      this.queue.splice(index, 1)[0].run()
    }
  }
}
export const mailReadScheduler = new MailReadScheduler()