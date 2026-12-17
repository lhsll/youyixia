"""Read-only source guards, NOT proof of native smoothness or latency."""
from pathlib import Path
import json
ROOT = Path(__file__).resolve().parent
entry = (ROOT / 'index.tsx').read_text()
ui = (ROOT / 'unified-ui.tsx').read_text()
render = (ROOT / 'mail-render-cache.ts').read_text()
bridge = (ROOT / 'mail-cache-bridge.ts').read_text()
checks = []
def check(ok, name):
    if not ok:
        raise AssertionError(name)
    checks.append(name)
check('await initializeMailCache()' not in entry, 'modal presentation no longer awaits cache migration/prune')
boxes = ui.split('async function refreshBoxes()', 1)[1].split('async function loadPage', 1)[0]
refresh = ui.split('async function refreshAggregate()', 1)[1].split('function updateUnified', 1)[0]
check(boxes.index('await initializeMailCache()') < boxes.index('await cachedValue<Mailbox[]>'), 'mailbox snapshot still waits for shared cache initialization')
check(refresh.index('await initializeMailCache()') < refresh.index('await cachedUnifiedHeaders(') < refresh.index('void loadPage(token)'), 'offline headers are restored before the first network page')
check('if(token!==sequence.current||!activeView.current)return' in refresh, 'disposed or superseded refresh cannot publish after cache startup')
check('getKey()!==credential||token!==cacheGeneration(scope)' in boxes, 'startup mailbox read retains credential/generation guard')
check('const unreadCounts = useMemo(' in ui and '[items])' in ui, 'loaded unread counts are not recalculated for chrome-only state')
check('const headerMatches = useMemo(' in ui and '[mergedItems, mode, sourceFilter, query, actionRevision, actionScopeRevision]' in ui, 'memoized projection observes merged inbox/junk headers, action activity and filters')
check('const visible = useMemo(' in ui and '[headerMatches, cachedMatches, mode, sourceFilter, query, preview, actionRevision, actionScopeRevision]' in ui, 'memoized search merge observes results and activity')
check('[visible, mode, groupingDay, searching, inboxPreferences.emphasizeStars]' in ui, 'group memo invalidates on local day or grouping preference change')
check('[groups, boxes, accounts, preview, inboxPreferences.listStyle, actionRevision, actionScopeRevision]' in ui, 'row memo invalidates for callback context, claims, locks and spinners')
check(ui.count('group.items.map(item => row(') == 1 and '{groupRows}' in ui, 'row subtree is constructed only in its memo')
check('await io.write(' not in render and '.catch(() => {})' in render, 'rebuildable derived write is optional and both rejection paths are handled')
check('!html.trim() || !context?.scope' in render, 'empty HTML skips derived-cache IO')
check('token===cacheGeneration(scope)' in bridge and 'next.put(scope,id,kind,value,meta,current)' in bridge, 'late derived writes still use the native queued generation guard')
print(json.dumps({'suite': 'interaction-latency-source-contracts', 'passed': len(checks), 'checks': checks, 'classification': 'static only; not UI/FPS/real-mail measurement', 'renderedApp': False}, ensure_ascii=False))
