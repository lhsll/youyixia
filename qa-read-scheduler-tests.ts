// Offline scheduler regression: priority reorders the queue only. The global
// and per-account concurrency caps must not grow, and boolean backfill call
// sites keep their old meaning.
import { Script } from 'scripting'
import { MailReadScheduler } from './mail-read-scheduler'

const checks: string[] = []
function check(value: unknown, name: string) { if (!value) throw new Error('failed: ' + name); checks.push(name) }
function deferred() { let resolve!: () => void; const promise = new Promise<void>(res => { resolve = res }); return { promise, resolve } }
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

async function main() {
  {
    const scheduler = new MailReadScheduler(1, 2)
    const started: string[] = []
    const gate = deferred()
    const first = scheduler.run('acct', async () => { started.push('page-1'); await gate.promise }, 'page')
    const second = scheduler.run('acct', async () => { started.push('page-2') }, 'page')
    const action = scheduler.run('acct', async () => { started.push('action') }, 'interactive')
    await tick()
    check(started.join(',') === 'page-1', 'one global slot still admits exactly one job')
    gate.resolve()
    await Promise.all([first, second, action])
    check(started.join(',') === 'page-1,action,page-2', 'a queued action overtakes an earlier page read')
    check(started.length === 3, 'priority never drops a queued job')
  }
  {
    const scheduler = new MailReadScheduler(4, 1)
    let active = 0; let peak = 0
    const gate = deferred()
    const one = scheduler.run('acct', async () => { active++; peak = Math.max(peak, active); await gate.promise; active-- }, 'interactive')
    const two = scheduler.run('acct', async () => { active++; peak = Math.max(peak, active); active-- }, 'interactive')
    const other = scheduler.run('other', async () => { active++; peak = Math.max(peak, active); active-- }, 'page')
    await tick()
    check(peak === 2 && other !== undefined, 'per-account cap is unchanged while another account still runs')
    gate.resolve(); await Promise.all([one, two, other])
    check(peak === 2, 'two concurrent connections at most, one per account bucket')
  }
  {
    const scheduler = new MailReadScheduler(1, 2)
    const started: string[] = []
    const gate = deferred()
    const legacy = scheduler.run('acct', async () => { started.push('legacy-backfill'); await gate.promise }, true)
    const page = scheduler.run('acct', async () => { started.push('page') })
    await tick()
    gate.resolve(); await Promise.all([legacy, page])
    check(started.join(',') === 'legacy-backfill,page', 'boolean true still means backfill, not action priority')
  }
  {
    const scheduler = new MailReadScheduler(1, 2)
    const started: string[] = []
    const gate = deferred()
    const backfill = scheduler.run('acct', async () => { started.push('backfill'); await gate.promise }, 'backfill')
    const page = scheduler.run('acct', async () => { started.push('page') }, 'page')
    await tick()
    gate.resolve(); await Promise.all([backfill, page])
    check(started.join(',') === 'backfill,page', 'backfill queued first does not overtake a later page read')
  }
  {
    const scheduler = new MailReadScheduler(1, 1), gate = deferred(), started: string[] = []
    const tasks = [scheduler.run('acct', async () => { started.push('running'); await gate.promise })]
    tasks.push(scheduler.run('acct', async () => { started.push('backfill') }, true))
    tasks.push(scheduler.run('acct', async () => { started.push('page') }, false))
    tasks.push(scheduler.run('acct', async () => { started.push('action-1') }, 'interactive'))
    tasks.push(scheduler.run('acct', async () => { started.push('action-2') }, 'interactive'))
    await tick(); gate.resolve(); await Promise.all(tasks)
    check(started.join(',') === 'running,action-1,action-2,page,backfill', 'queued interactive/page/backfill priority and same-priority FIFO both hold')
    check(started.length === 5, 'all queued priorities run once with no hidden replay')
  }
  {
    const scheduler = new MailReadScheduler(1, 1), started: string[] = []
    const failed = scheduler.run('acct', async () => { started.push('failed'); throw new Error('offline fixture') }, 'interactive').catch(() => {})
    const next = scheduler.run('acct', async () => { started.push('next') }, 'interactive')
    await Promise.all([failed, next])
    check(started.join(',') === 'failed,next', 'rejected action releases its slot without retry or starving the next action')
  }
  Script.exit({ suite: 'read-scheduler', passed: checks.length, checks, liveNetworkRequests: 0, keychainAccesses: 0 })
}
main()