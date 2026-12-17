"""Read-only wiring checks. Not native swipe gestures, FPS, or real-mail mutations."""
from pathlib import Path
import json
ROOT = Path(__file__).resolve().parent
ui = (ROOT / 'unified-ui.tsx').read_text()
state = (ROOT / 'inbox-action-activity.ts').read_text()
row = (ROOT / 'spark-components.tsx').read_text()
action = ui.split('  async function runInboxAction(', 1)[1].split('  async function unlockInboxAction(', 1)[0]
checks = []
def check(value, label):
    if not value:
        raise AssertionError(label)
    checks.append(label)
check(action.index("title: '最后确认删除'") < action.index('const submitPreparedAction') < action.index('submit(item.key)') < action.index('stage(item.key,') and 'onPrepared: submitPreparedAction' in action, 'all delete confirmations precede staging; Seek gate controls post-confirmation submit callback')
check("kind === 'delete' || capability.completeRemoves ? 'remove' : 'read'" in action and 'completeRemoves: true' in (ROOT / 'inbox-actions.ts').read_text(), 'both Seek folder archive and external archive stage removal, never mark-read')
check('const mergedItems = useMemo(() => junkItems.length ? mergeHeaderRows(items, junkItems) : items' in ui and 'presentation(actionActivity.current.project(mergedItems), mode)' in ui, 'loaded and optional junk headers share pending presentation')
check('presentation(actionActivity.current.project(mergeHeaderRows(headerMatches, cachedMatches)), mode)' in ui, 'cached search cannot reveal a temporarily hidden row')
check(all('presentation(' not in line for line in ui.splitlines() if 'setItems(' in line or 'setCachedMatches(' in line), 'no pending presentation output is fed back to canonical state')
check('const pendingCount = actionActivity.current.pendingCount()' in ui and '等待服务器确认' in ui and 'seek-inbox-action-pending' in ui, 'one state map drives an explicit pending notice')
check('!visible.length && !pendingCount' in ui, 'pending last row never displays a false cleared inbox')
check('hydrate(old, cached, allowed)' in ui and 'this.pending(item.key)' in state, 'cache refresh pins only eligible pending rollback headers')
check(action.index('recover(old, item, eligible())') < action.index('release(item.key, scope)'), 'failure recovers canonical header before clearing only its pending state')
check('currentQuery.current === searchAtSubmit' in action, 'failed body-search hit is restored only in its original query')
check('scope !== actionActivity.current.scope(item.key)' in action and '!activeView.current || !sameAccount()' in action, 'account identity is checked before submit and after provider result')
check('new Map<string, InboxActionGate>()' in ui and 'const scope = actionActivity.current.scope(item.key), gate = actionGateFor(scope)' in action and 'this.inflightKeys.has(key)' in state and 'markUncertain(item.key, scope)' in action, 'credential gates retain a source-key in-flight/uncertain barrier across reconnect')
check('release(item.key, scope)' in action and 'private stateKey(key: string, scope = this.scope(key))' in state, 'retired credential finally cannot release replacement action')
check('beginRefresh() {}' in state and 'commitRemoval(item.key, scope)' in action, 'cached refresh cannot clear original-scope late ACK projections')
check('[scopeKey, mode, connected, preview, setupPreview, actionScopeRevision]' in ui and 'setItems([]); setCachedMatches([]); setActiveMail(null); setActionNotice(null)' in ui, 'credential changes clear old search and restart the actual sync engine')
check('verificationScope = actionActivity.current.uncertainScope(item.key) || scope' in ui and 'actionActivity.current.acknowledge(item.key)' in ui, 'reconnected uncertain result can still be explicitly verified and unlocked')
check('visibleActionProblems = actionProblems.filter(problem => problem.scope ===' in ui, 'old account errors are not displayed or unlocked as new account errors')
mail_row = row.split('export function SparkMailRow(', 1)[1].split('export function SparkHeader(', 1)[0]
leading = mail_row.split('leadingSwipeActions={', 1)[1].split('trailingSwipeActions={', 1)[0]
trailing = mail_row.split('trailingSwipeActions={', 1)[1].split('contextMenu={', 1)[0]
check('allowsFullSwipe: true' in leading and 'action={actions.complete}' in leading, 'full right swipe dispatches provider archive action')
check('title={swipe.title}' in leading and 'systemImage={swipe.systemImage}' in leading, 'right swipe names and depicts the actual provider action')
check('allowsFullSwipe: true' in trailing and 'action={actions.remove}' in trailing, 'full left swipe dispatches the existing confirmed-delete path')
check('title="删除"' in trailing and 'systemImage="trash"' in trailing and 'tint="systemRed"' in trailing, 'left swipe has a clear red trash action')
check('role="destructive"' not in trailing, 'native swipe must not eagerly remove a row before the user confirms')
check(all('disabled={actions.disabled || busy}' in edge and 'actions && !actions.reason' in edge for edge in [leading, trailing]), 'both edges preserve busy, uncertainty and capability guards')
check('actions ? swipe.hint' in mail_row and '右滑完成' not in mail_row, 'accessibility describes available gestures without promising completion or nonexistent actions')
check("remove: () => { void runInboxAction(item, 'delete') }" in ui and "complete: () => { void runInboxAction(item, 'complete') }" in ui, 'both row callbacks still use the guarded production controller')
check('DragGesture' not in mail_row and 'onTapGesture' not in mail_row, 'swipe handling stays native instead of competing with vertical list scroll')
check('preparingCount = actionActivity.current.preparingCount()' in ui and 'seek-inbox-archive-preparing' in ui and '尚未移动邮件' in ui, 'archive preparation is visible but distinct from submitted network state')
check('this.pending(item.key) || this.preparing(item.key)' in state and '!pendingCount && !preparingCount' in ui, 'refresh and empty-state logic retain archive preparation headers')
check('if (result.kind === \'cancelled\') return' in action and "title: '创建“归档”文件夹？'" in action, 'first-use creation cancellation has no success or permanent row removal')
print(json.dumps({'suite': 'swipe-feedback-source-contracts', 'passed': len(checks), 'checks': checks, 'classification': 'static wiring only; not device swipe/FPS proof'}, ensure_ascii=False))
