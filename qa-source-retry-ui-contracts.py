"""Offline source contracts only. Never executes the UI or any mailbox IO."""
from pathlib import Path
import json

ROOT = Path(__file__).resolve().parent
policy = (ROOT / 'mail-source-retry.ts').read_text()
engine = (ROOT / 'aggregate-inbox.ts').read_text()
ui = (ROOT / 'unified-ui.tsx').read_text()
service = (ROOT / 'external-service.ts').read_text()
tests = (ROOT / 'qa-source-retry-tests.ts').read_text()
junk_tests = (ROOT / 'qa-junk-scan-tests.ts').read_text()
checks = 0

def check(value, label):
    global checks
    if not value:
        raise AssertionError(label)
    checks += 1

# Policy: fixed bounds, structured allowlist, no broad/TLS replay, no writes.
check('SOURCE_RETRY_DELAYS_MS = [5000, 15000, 30000] as const' in policy, 'fixed 5s/15s/30s table')
for code in ['auth', 'permission', 'validation', 'protocol', 'too-large', 'cancelled', 'uncertain']:
    check(code in policy, 'non-retryable class present: ' + code)
check('error.transientRead === true' in policy, 'external network retry uses only the explicit transientRead hint')
check("error.reason !== 'WRITE_TIMEOUT'" in policy and '(error.retryable || error.attempts >= 3)' in policy, 'only retryable or transport-exhausted safe timeouts start an idle round')
check("if (error.uncertain) return info('uncertain', false, error)" in policy, 'uncertain outcomes never replay')
check("case 'timeout': return info('timeout', true, error)" in policy and "case 'server': return info('server', true, error)" in policy, 'seek narrow retryable codes')
check("default: return info(error.code, false, error)" in policy, 'seek unknown codes fail closed')
for forbidden in ['flags(', 'moveSpecial(', '.send(', 'fetch(', 'Keychain.', 'Storage.', 'SQLite.', 'Pasteboard.', 'Safari.']:
    check(forbidden not in policy, 'retry policy has no write/IO dependency: ' + forbidden)
check('class SourceRetryScheduler' in policy and 'setReady(' in policy and 'reset()' in policy and 'dispose()' in policy, 'scheduler owns pause/reset/dispose')
check('this.generation++' in policy and 'if (generation !== this.generation) return' in policy, 'stale timer/outcome generation guard')
check('this.exhausted.add(sourceId)' in policy and 'this.exhausted.has(failure.sourceId)' in policy, 'exhausted source cannot resurrect a fourth attempt')
check('entry.attempts++' in policy and 'this.delays[entry.attempts]' in policy, 'per-source attempt counter drives the next delay')

# Engine: directed retry keeps the same state, cursor and emitted set.
check('async retryFailed(' in engine and 'failure?.retryable' in engine, 'engine retries only retryable failures')
check('state.source.fetch(state.cursor' in engine and 'previousCursor' in engine, 'retry resumes from the stored cursor')
check('if (!exhausted && nextCursor === previousCursor) throw' in engine, 'no-progress page fails instead of advancing')
check('state.cursor = nextCursor' in engine and 'state.exhausted = exhausted' in engine and 'state.failure = undefined' in engine, 'cursor is committed only after successful validation')
check('await Promise.all(Array.from({ length: Math.min(3, targets.length) }' in engine, 'bounded retry fan-out')
check('this.pump(output, removedKeys)' in engine and 'attempted: targets.map' in engine, 'retry result preserves merge and reports attempted sources')
check('failed after advancing keeps its exact next cursor' in engine, 'cursor preservation is documented')
check('this.emitted' in engine and 'state.buffer' in engine, 'retry keeps the same emitted/buffer state')
for forbidden in ['flags(', 'moveSpecial(', 'send(', 'deleteMail(', 'moveMailToFolder(']:
    check(forbidden not in engine[engine.index('async retryFailed('):engine.index('private snapshot(')], 'retry path has no server write: ' + forbidden)

# UI: scheduler reset, strict idle readiness, stale guards and cleanup.
check('new SourceRetryScheduler' in ui and 'onRetry: sourceIds => retryHandler.current(sourceIds)' in ui, 'UI wires the scheduler through a current-render handler')
check('sourceRetry?.reset()' in ui, 'manual refresh resets retry state')
refresh = ui[ui.index('async function refreshAggregate()'):ui.index('retryHandler.current = async sourceIds')]
check('retryBusy.current = 0' in refresh and 'pendingPage.current = false' in refresh, 'refresh clears retry/page locks')
check('junkScanToken.current++' in refresh and 'junkScanned.current.clear()' in refresh and 'junkHold.current = true' in refresh, 'refresh starts a new Junk round and holds it until the page settles')
check('sourceRetry.setReady(!preview && foreground && loaded && !loading && !activeMail && !sidebar && !searching && !error && modalDepth === 0 && !actionActivity.current.confirming() && !actionActivity.current.anyPending() && !actionActivity.current.anyPreparing())' in ui, 'strict foreground/idle readiness includes modal, confirmation and archive preparation gates')
check('if (!foregroundRef.current || loading || activeMail || sidebar || searching || modalBusyRef.current !== 0) return null' in ui, 'fire-time foreground/reader/sidebar/search/modal guard')
check('if (pageLock.current || retryBusy.current !== 0 || actionActivity.current.confirming() || actionActivity.current.anyPending() || actionActivity.current.anyPreparing()) return null' in ui, 'fire-time page/confirmation/pending/preparing guard')
check('const [modalDepth, setModalDepth] = useState(0)' in ui and 'modalBusyRef.current++' in ui and 'modalBusyRef.current = Math.max(0, modalBusyRef.current - 1)' in ui, 'modal depth has a synchronous ref and a state mirror')
check('if (activeView.current) setModalDepth(modalBusyRef.current)' in ui, 'modal begin/end setState is guarded after unmount')
check(ui.count('beginModal()') == 5 and ui.count('endModal()') == 5, 'settings/addAccount/openTool/compose all balance begin/end modal (plus definitions)')
for name in ['async function settings()', 'async function addAccount()', 'async function openTool(', 'async function compose()']:
    start = ui.index(name)
    check('beginModal()' in ui[start:start + 240], name + ' enters modal busy before presenting')
    check('finally' in ui[start:start + 900] and 'endModal()' in ui[start:start + 900], name + ' releases modal busy in finally')
check('if (pageLock.current || retryBusy.current !== 0) { if (token === sequence.current) pendingPage.current = true; return }' in ui, 'page load queues behind an idle retry instead of racing it')
check('token !== sequence.current || engine.current !== activeEngine || !activeView.current' in ui, 'late retry progress/result guard')
check('if (retryBusy.current === token) retryBusy.current = 0' in ui, 'an older retry cannot clear a newer lock')
check('useEffect(() => () => { sourceRetry?.dispose() }, [sourceRetry])' in ui, 'unmount/scope scheduler cleanup')
check('sourceRetry.setReady(' in ui and "setForeground(phase==='active')" in ui, 'background transition pauses the timer')
check('sourceRetry?.dispose()' in ui, 'dispose is called')
check('sourceRetry?.note(partialErrors)' in ui, 'scheduler reconciles structured failures')

# Junk is a sequential, optional side channel merged into the existing list.
check('scanJunkCodes' in ui and 'await externalMailService.scanJunkCodes(account.id' in ui, 'Junk scan uses the service method directly')
check('const JUNK_LABEL_SUFFIX' in ui and 'externalUnified(account, externalMessageSummary(mail))' in ui, 'Junk summaries reuse externalUnified without bodies')
check('const mergedItems = useMemo(() => junkItems.length ? mergeHeaderRows(items, junkItems) : items' in ui, 'Junk rows merge into the existing list projection')
check('const headerMatches = useMemo(() => visibleInboxItems(actionActivity.current.presentation(actionActivity.current.project(mergedItems)' in ui, 'Junk rows share the existing source/filter projection')
check('for (const account of junkAccounts)' in ui and 'await new Promise<void>(resolve => setTimeout(resolve, 0))' in ui, 'accounts scan sequentially and yield')
check('junkScanned.current.get(account.id)' in ui and 'junkScanned.current.set(account.id, own)' in ui and 'type JunkRoundMark = { token: number; runId: number }' in ui, 'Junk completion is scoped to generation and run')
check('junkInFlight.current.get(account.id)' in ui and 'junkInFlight.current.set(account.id, own)' in ui and 'if (junkInFlight.current.get(account.id)?.runId === runId) junkInFlight.current.delete(account.id)' in ui, 'an old generation cannot release a newer Junk flight')
check('junkHold.current = true' in ui and 'if (!junkReady || !junkAccounts.length || junkHold.current) return' in ui and 'junkHold.current = false' in ui, 'refresh synchronously holds Junk until the first page settles')
check('const [junkClock,setJunkClock]=useState(0)' in ui and 'recentJunkHeader(item.externalMail, now)' in ui and 'setJunkClock(value => value + 1)' in ui, 'expired Junk summaries leave the presentation without provider reads')
check('[junkByAccount, junkClock, foreground]' in ui and "foregroundRef.current=phase==='active';setForeground(phase==='active')" in ui, 'foreground transition synchronously pauses reads and immediately recomputes expiry')
check('|| junkHold.current || pageLock.current || retryBusy.current !== 0' in ui, 'Junk cancellation sees synchronous refresh/page/retry locks before the next render')
check('export function junkCandidateAccounts' in ui and 'junkCandidateAccounts(accounts, sourceFilter, failedExternalSources)' in ui, 'Junk candidates exclude failed login sources and keep healthy accounts')
check('const failedExternalSources = useMemo(() => new Set(partialErrors.map(error => error.sourceId)), [partialErrors])' in ui, 'failed inbox sources are indexed by source id')
check('const failedSourceRef = useRef(failedExternalSources); failedSourceRef.current = failedExternalSources' in ui and 'failedSourceRef.current.has(`external:${account.id}`)' in ui, 'a result resolving before cleanup cannot publish for a newly failed source')
check('const junkReady = !preview && foreground && loaded && !loading && !activeMail && !sidebar && !searching && !error && modalDepth === 0 && !actionActivity.current.confirming() && !actionActivity.current.anyPending() && !actionActivity.current.anyPreparing()' in ui, 'Junk readiness includes modal, confirmation, pending and preparing gates')
check('!activeView.current || !foregroundRef.current || modalBusyRef.current !== 0 || actionActivity.current.confirming() || actionActivity.current.anyPending() || actionActivity.current.anyPreparing()' in ui, 'Junk stale predicate re-checks foreground/modal/confirmation/pending/preparing')
check('isCancelled: stale' in ui, 'Junk scan uses one generation-scoped stale predicate')
check('if (stale()) { discard(); return }' in ui and 'if (failedSourceRef.current.has(`external:${account.id}`)) { discard(); continue }' in ui, 'late Junk result is discarded after cancellation or login failure')
check('setJunkByAccount(old => ({ ...old, [account.id]: found.map(mail => junkUnified(account, mail)) }))' in ui, 'Junk results replace per account')
junk = ui[ui.index('const failedExternalSources'):ui.index("useEffect(()=>{if(preview)return;return subscribeMailCache")]
check('setError(' not in junk and 'setPartialErrors(' not in junk, 'Junk failure never becomes inbox failure')
for forbidden in ['.flags(', '.moveSpecial(', '.send(', '.attachment(']:
    check(forbidden not in junk, 'Junk scan has no mailbox write: ' + forbidden)
check('buildAggregateSources' not in junk and 'AggregateInboxEngine(' not in junk, 'Junk scan creates no new source/cursor/engine')
check('setItems(' not in junk, 'Junk scan does not mutate canonical inbox items')
check('updateJunk(previousKey, updated)' in ui and 'removeJunk(key)' in ui, 'reader/action updates also maintain Junk rows')

# Service: oversized message is skipped, expired throttle summaries are pruned.
check("if (error instanceof ExternalMailError && error.code === 'too-large') continue" in service, 'service skips one oversized Junk body and continues')
check('const recent = previous.items.filter(mail => recentJunkHeader(mail, now))' in service and 'previous.items = recent' in service, 'service re-filters and prunes expired cached summaries')
check('one oversized Junk message is skipped and later candidates still produce summaries' in junk_tests and 'non-oversize Junk failure aborts instead of continuing to later candidates' in junk_tests, 'Junk tests cover oversized skip/continue and fatal abort')
check('expired cached Junk summaries are filtered without a new provider read' in junk_tests and 'expired cached Junk summaries are pruned in memory' in junk_tests, 'Junk tests cover expired summary reuse')

# Tests are offline and cover the policy/engine, not the service scan.
check('class FakeTimers' in tests and 'onRetry' in tests and 'AggregateInboxEngine' in tests, 'offline scheduler and engine coverage')
check('5000,15000,30000' in tests, 'test asserts the fixed backoff')
check('stale in-flight outcome cannot rearm after reset' in tests, 'test covers stale outcome guard')
check('reset lets a new generation start its own retry while the old one is still in flight' in tests and 'old-generation settle cannot clear or rearm the new generation' in tests, 'test covers generation isolation with an in-flight old retry')
check('junkCandidateAccounts' in tests and 'Junk skips only the login-failed source' in tests, 'test covers login-failed Junk exclusion')
check('healthy source is never re-read by directed retry' in tests, 'test covers no successful-source replay')
check('failed continuation keeps the advanced cursor' in tests, 'test covers cursor preservation')
for forbidden in ['fetch(', 'Keychain.', 'Storage.', 'SQLite.', 'Pasteboard.', 'Safari.', 'console.log']:
    check(forbidden not in tests, 'retry test has no live IO: ' + forbidden)

print(json.dumps({'passed': True, 'checks': checks, 'suite': 'source-retry-ui-contracts', 'runtime_or_live_io_test': False}, ensure_ascii=False))
