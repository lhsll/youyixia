"""Static source contracts only: not native interaction or measured device performance."""
from pathlib import Path
import json

root = Path(__file__).resolve().parent
ui = (root / 'unified-ui.tsx').read_text()
classic = (root / 'classic-ui.tsx').read_text()
service = (root / 'external-service.ts').read_text()
action = ui[ui.index('  async function runInboxAction('):ui.index('  async function unlockInboxAction(')]
row = ui[ui.index('  function row('):ui.index('  function changeInboxPreferences(')]
remove = classic[classic.index('  async function removeMail()'):classic.index('  async function doubleConfirmMail()')]
checks = []
def check(value, label):
    assert value, label
    checks.append(label)

check('const actionLock' not in ui and 'setPendingAction(' not in ui, 'no global single-mail action mutex or global spinner')
check('actionActivity.current.claimed(item.key)' in action, 'duplicate guard uses exact composite key synchronously')
check("claim(item.key, kind === 'delete')" in action and 'if (seekArchive) actionActivity.current.prepare(item.key)' in action and 'beginConfirmation(item.key)' in action and 'endConfirmation(item.key, scope)' in action, 'delete claims before awaiting; archive preparation locks only its actual confirmation dialog')
check(action.index("title: '最后确认删除'") < action.index('submit(item.key)'), 'both Seek delete confirmations precede network activity')
check(action.index('const submitPreparedAction = () =>') < action.index('submit(item.key)') < action.index('setActiveMail(current => current?.key === item.key ? null : current)') and 'onPrepared: submitPreparedAction' in action and 'if (!seekArchive) submitPreparedAction()' in action, 'reader returns only when submission callback runs; Seek waits for preparation')
check(action.index('await gate.run') < action.index("if (result.kind === 'removed') removeUnified"), 'real row removal occurs only after provider success')
check(action.index('await gate.run') < action.rindex('showActionNotice('), 'real success notice waits for provider acknowledgement')
check('finally {' in action and 'release(item.key, scope)' in action, 'cancel and failure always release only their own UI activity')
check('busy={actionActivity.current.pending(item.key)}' in row, 'row spinner reflects submission, not confirmation')
check('busy: actionActivity.current.pending(activeMail.key) || actionActivity.current.preparing(activeMail.key)' in ui, 'reader shows pending submission or explicit archive preparation, not bare delete claims')
check('!actionActivity.current.claimed(item.key)' in row, 'pending row cannot open a conflicting reader')
check('if (!actionActivity.current.confirming() && !actionActivity.current.claimed(item.key) && !actionActivity.current.inflight(item.key)) setActiveMail(item)' in row, 'other mail remains openable while a different key is pending')
check('setActionProblems(old => [...old.filter(' in ui, 'concurrent failures queue instead of overwriting unrelated failures')
check('dismissActionProblem(actionProblem.item.key)' in ui, 'closing one failure preserves the remaining failures')
check('actionActivity.current.project(mergeHeaderRows(old,result.items' in ui, 'late page merges retain confirmed removal/read projection')
check('actionActivity.current.project(mergeHeaderRows(headerMatches,cachedMatches))' in ''.join(ui.split()), 'cached-search merge cannot resurrect confirmed removals')
check('actionActivity.current.hydrate(old, cached, allowed)' in ui, 'cache hydration retains pending rollback headers and respects confirmed results')
check('actionActivity.current.anyPending()' in ui and 'cacheVersion,actionRevision])' in ui, 'automatic backfill pauses and re-evaluates around mail actions')
check(remove.index('lock.current = true') < remove.index('doubleConfirmMail()') < remove.index('setBusy(true)') < remove.index('await deleteMail(id)'), 'classic delete claims before confirmation but spins only after acceptance')
check("}, undefined, 'interactive').catch(error" in service, 'provider move queue gives explicit priority to user actions')
check('bindSeekActionPorts' in (root / 'inbox-actions.ts').read_text(), 'live Seek actions bind their submitted credential')
print(json.dumps({'suite': 'mail-action-ui-source-contracts', 'classification': 'static source checks, not native interaction', 'passed': len(checks), 'checks': checks, 'liveNetworkRequests': 0, 'keychainAccesses': 0}, ensure_ascii=False))
