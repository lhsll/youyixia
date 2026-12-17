/* Offline unit harness for the exact Junk useEffect body, not a native UI or mailbox test.
 * Reads only unified-ui.tsx. Strips only the known `const own: JunkRoundMark` annotation
 * and `new Promise<void>` (if present). Fake refs, state setter, timers and mail service.
 * No production source, test, contract or report is written. No real IO.
 */
const fs = require('node:fs')
const path = require('node:path')
const source = fs.readFileSync(path.join(__dirname, 'unified-ui.tsx'), 'utf8')
let assertions = 0
const scenarios = []
function check(value, label) { if (!value) throw new Error(label); assertions++ }
function deferred() { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail }); return { promise, resolve, reject } }
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const effectStart = source.indexOf('    // refreshAggregate/loadPage set this synchronously.')
const effectEnd = source.indexOf('\n  }, [junkReady, junkAccounts', effectStart)
check(effectStart >= 0 && effectEnd > effectStart, 'Junk effect extraction is bounded')
const rawEffect = source.slice(effectStart, effectEnd)
check(rawEffect.includes('const own: JunkRoundMark = { token, runId }'), 'extracted body contains the known JunkRoundMark annotation')
check(rawEffect.includes('new Promise<void>('), 'extracted body contains the known Promise<void> annotation')
check(rawEffect.includes('junkHold.current || pageLock.current || retryBusy.current !== 0'), 'latest synchronous blockers are present')
check(rawEffect.includes('actionActivity.current.anyPending()'), 'latest pending-action guard is present')
check(rawEffect.includes('failedSourceRef.current.has'), 'latest login-failure publish guard is present')
check(source.includes("foregroundRef.current=phase==='active'"), 'scene listener synchronizes foregroundRef')
check(source.includes('}, [junkByAccount, junkClock, foreground])'), 'junkItems memo depends on foreground')
const effectBody = rawEffect
  .replace('const own: JunkRoundMark = { token, runId }', 'const own = { token, runId }')
  .replaceAll('new Promise<void>(', 'new Promise(')
check(!effectBody.includes('JunkRoundMark') && !effectBody.includes('new Promise<void>'), 'only the authorized TS annotations were removed')

const generatedEffect = [
  'const { junkReady, junkAccounts, junkHold, junkScanToken, junkRun, sequence, activeView,',
  '  foregroundRef, modalBusyRef, actionActivity, pageLock, retryBusy, junkScanned, junkInFlight,',
  '  externalMailService, failedSourceRef, setJunkByAccount, junkUnified } = env;',
  'return () => {',
  effectBody,
  '};',
].join('\n')
const makeEffect = new Function('env', generatedEffect)

function fixture(options = {}) {
  const accounts = options.accounts || [{ id: 'a' }]
  const state = { scans: [], published: [], junkByAccount: {} }
  const ref = value => ({ current: value })
  const junkScanned = new Map()
  const junkInFlight = new Map()
  const foregroundRef = ref(options.foreground !== false)
  const env = {
    junkReady: options.ready !== false,
    junkAccounts: accounts,
    junkHold: ref(Boolean(options.hold)),
    junkScanToken: ref(options.token === undefined ? 1 : options.token),
    junkRun: ref(0),
    sequence: ref(10),
    activeView: ref(true),
    foregroundRef,
    modalBusyRef: ref(options.modal || 0),
    pageLock: ref(Boolean(options.pageLock)),
    retryBusy: ref(options.retryBusy || 0),
    actionActivity: { current: { anyPending: () => Boolean(options.pending), anyPreparing: () => Boolean(options.preparing), confirming: () => Boolean(options.confirming) } },
    failedSourceRef: ref(options.failedSources || new Set()),
    junkScanned: { current: junkScanned },
    junkInFlight: { current: junkInFlight },
    externalMailService: {
      scanJunkCodes: (accountId, scanOptions) => {
        const entry = deferred()
        state.scans.push({ accountId, options: scanOptions, ...entry })
        return entry.promise
      },
    },
    setJunkByAccount: updater => {
      state.junkByAccount = updater(state.junkByAccount)
      state.published.push(state.junkByAccount)
    },
    junkUnified: (account, mail) => ({ key: account.id + ':' + mail.id, accountId: account.id, externalMail: mail }),
  }
  return { env, state, junkScanned, junkInFlight }
}

async function main() {
  // Background cancellation must release both markers so foreground can retry.
  scenarios.push('background-cancel-reopen')
  {
    const f = fixture()
    const effect = makeEffect(f.env)
    effect()
    check(f.state.scans.length === 1 && f.state.scans[0].accountId === 'a', 'initial foreground Junk read starts')
    const first = f.state.scans[0]
    check(first.options.isCancelled() === false, 'initial read is current')
    f.env.foregroundRef.current = false
    check(first.options.isCancelled() === true, 'background makes the in-flight read stale')
    first.reject(new Error('synthetic background cancellation'))
    await flush()
    check(!f.junkScanned.has('a') && !f.junkInFlight.has('a'), 'background cancellation clears both Junk markers')
    check(f.state.published.length === 0, 'cancelled background read publishes nothing')
    f.env.foregroundRef.current = true
    effect()
    check(f.state.scans.length === 2, 'foreground reopen starts a new Junk read')
    f.state.scans[1].resolve([{ id: 'm1' }])
    await flush()
    check(f.state.published.length === 1 && f.state.published[0].a[0].externalMail.id === 'm1', 'reopened Junk read publishes')
  }

  // Refresh starts a new token while the old read is in flight; the new run
  // may join, and the old finally must not delete the new marker.
  scenarios.push('refresh-old-finally-new-marker-and-join')
  {
    const f = fixture({ token: 1 })
    const cleanupOld = makeEffect(f.env)()
    check(f.state.scans.length === 1, 'old-token read starts')
    const old = f.state.scans[0]
    f.env.junkScanToken.current = 2
    cleanupOld()
    makeEffect(f.env)()
    check(f.state.scans.length === 2, 'new token run joins the old in-flight read')
    const fresh = f.state.scans[1]
    old.reject(new Error('synthetic refresh cancellation'))
    await flush()
    const mark = f.junkScanned.get('a')
    const flight = f.junkInFlight.get('a')
    check(Boolean(mark && flight), 'new run markers survive the old settle')
    check(mark.token === 2 && mark.runId === flight.runId && mark.runId > 1, 'old run finally cannot delete the new marker')
    check(f.state.published.length === 0, 'old cancelled read cannot publish')
    fresh.resolve([{ id: 'm2' }])
    await flush()
    check(f.state.published.length === 1 && f.state.published[0].a[0].externalMail.id === 'm2', 'joined new run publishes after old cancellation')
    check(!f.junkInFlight.has('a'), 'new flight releases after completion')
  }

  // Stale render guards must block synchronously even if junkReady is true.
  scenarios.push('synchronous-blockers')
  for (const item of [
    ['background-at-entry', { foreground: false }],
    ['pending-action', { pending: true }],
    ['preparing-archive', { preparing: true }],
    ['confirming-action', { confirming: true }],
    ['page-lock', { pageLock: true }],
    ['retry-busy', { retryBusy: 1 }],
    ['junk-hold', { hold: true }],
    ['modal-busy', { modal: 1 }],
    ['not-ready', { ready: false }],
  ]) {
    const label = item[0], options = item[1]
    const f = fixture(options)
    makeEffect(f.env)()
    await flush()
    check(f.state.scans.length === 0, label + ' blocks before any Junk read')
  }

  // A login failure arriving after the read started must discard that result,
  // while the next healthy account still scans.
  scenarios.push('login-failure-late')
  {
    const f = fixture({ accounts: [{ id: 'a' }, { id: 'b' }] })
    makeEffect(f.env)()
    check(f.state.scans.length === 1 && f.state.scans[0].accountId === 'a', 'healthy first account starts')
    f.env.failedSourceRef.current = new Set(['external:a'])
    f.state.scans[0].resolve([{ id: 'secret-a' }])
    await flush()
    check(f.state.published.length === 0, 'late login failure does not publish a Junk result')
    check(!f.junkScanned.has('a'), 'failed account marker is discarded')
    check(f.state.scans.length === 2 && f.state.scans[1].accountId === 'b', 'healthy account continues after the discarded result')
    f.state.scans[1].resolve([{ id: 'mail-b' }])
    await flush()
    check(f.state.published.length === 1 && Object.keys(f.state.published[0]).join(',') === 'b', 'only the healthy account is published')
    check(f.state.published[0].b[0].externalMail.id === 'mail-b', 'healthy Junk result survives')
    check(!f.junkInFlight.has('b'), 'healthy flight releases after completion')
  }

  console.log(JSON.stringify({
    suite: 'junk-ui-effect-guards',
    passed: true,
    assertions,
    scenarios,
    extraction: {
      file: 'unified-ui.tsx',
      from: '// refreshAggregate/loadPage set this synchronously.',
      to: 'Junk useEffect dependency array',
      stripped: ['const own: JunkRoundMark', 'new Promise<void>'],
    },
    junkMemoExecuted: false,
    junkMemoBoundary: 'not executed: its callback has a second TS annotation; only the authorized annotations were stripped',
    classification: 'exact extracted Junk useEffect body with named TS annotations removed; fake refs/state/service, not native UI rendering, gesture, or mailbox IO',
    realMailboxAccesses: 0,
    realNativeUIAccesses: 0,
    realKeychainAccesses: 0,
    realStorageWrites: 0,
  }))
}
main().catch(error => { console.error('FAILED_MESSAGE=' + String(error && error.message ? error.message : error)); if (error && error.stack) console.error(error.stack); process.exitCode = 1 })
