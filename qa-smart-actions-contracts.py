"""Offline source contracts only. Does not execute the UI or any mailbox IO."""
from pathlib import Path
import json
import re
ROOT = Path(__file__).resolve().parent
engine = (ROOT / 'mail-smart-actions.ts').read_text()
ui = (ROOT / 'mail-reader-smart-actions.tsx').read_text()
reader = (ROOT / 'spark-reader.tsx').read_text()
preview = (ROOT / 'qa-smart-actions-preview.tsx').read_text()
checks = 0

def check(value, label):
    global checks
    if not value:
        raise AssertionError(label)
    checks += 1

for forbidden in ['fetch(', 'Keychain.', 'Storage.', 'FileManager.', 'SQLite.', 'Pasteboard.', 'Safari.', 'console.log', 'console.error', 'setTimeout(']:
    check(forbidden not in engine, 'pure engine has no ' + forbidden)
for forbidden in ['fetch(', 'Keychain.', 'Storage.', 'FileManager.', 'getString(', 'getItems(', 'setString(', 'Clipboard.', 'console.log', 'console.error']:
    check(forbidden not in ui, 'UI cannot silently exfiltrate or downgrade via ' + forbidden)
check('SMART_TEXT_LIMIT = 64 * 1024' in engine and 'SMART_HTML_LIMIT = 128 * 1024' in engine, 'whole-source limits')
check('tokens.length > 16_000' in engine and 'stack.length > 128' in engine, 'token and depth limits')
check('links.length < 3' in engine, 'bounded link result')
check("codes.length === 1 ? codes[0] : ''" in engine, 'ambiguous codes hidden')
check('localOnly: true' in engine and 'SENSITIVE_CLIPBOARD_TTL_MS = 60_000' in engine, 'native limited clipboard policy')
check('expirationDate: new Date' in engine, 'native expiration instead of clear timer')
check('Pasteboard.setItems' in ui and "'public.plain-text': text" in ui, 'native text-only copy')
check("if (!current()) return 'stale'" in engine, 'stale account guard')
confirm = engine.index('await port.confirm(url)')
check(engine.index("if (!current()) return 'stale'", confirm) < engine.index('await port.open(url)'), 'recheck identity after confirmation')
check(ui.index('if (preview)') < ui.index('copyMailSmartAction(value'), 'preview never writes clipboard')
check(ui.index('if (preview)') < ui.index('openMailVerificationLink(value'), 'preview never launches browser')
check('mounted.current = false' in ui and 'mounted.current && active.current === key' in ui and 'isSamePage(key) && current()' in ui, 'unmount, identity and account guards')
perform = ui[ui.index('async function perform('):ui.index('  if (!result ||')]
check('if (pending.current) return' in perform, 'double tap guard')
check('if (!isCurrent(key)) { if (isSamePage(key)) setNotice(STALE_ACTION_NOTICE); return }' in perform and '账户或缓存状态已变化' in ui, 'stale account guard has an explicit notice')
check(perform.index('if (pending.current) return') < perform.index('if (!isCurrent(key))') < perform.index('if (preview)') < perform.index('pending.current = true') < perform.index('await openMailVerificationLink'), 'guards run before starting protected actions')
check(perform.index('pending.current = true') < perform.index('await copyMailSmartAction'), 'copy is locked before awaiting native port')
check('finally { pending.current = false; if (isSamePage(key)) setBusy(false) }' in perform, 'pending and same-page busy always release even when the account becomes stale')
check(perform.count("if (isSamePage(key)) setNotice(!isCurrent(key) || status === 'stale' ? STALE_ACTION_NOTICE") == 2, 'copy and open both explain mid-action invalidation without updating another page')
check('const input = useMemo(' in ui and 'extractMailSmartActions(input)' in ui and 'clearTimeout(timer)' in ui, 'memoized input and cancellable post-mount extraction')
check('!result.code && !result.links.length && !result.ambiguousCode && !result.limited' in ui, 'ordinary email unchanged but limits are explained')
check('检测到多个验证码候选' in ui and '正文超过本次本地识别预算' in ui, 'ambiguity and limit notices')
check('current: () => boolean' in ui and 'current = () => true' not in ui, 'required current-account guard')
check('!loading && !error && (!renderContext || contextCurrent)' in reader, 'no stale/loading/error shortcuts')
check('renderContext.generation === cacheGeneration(renderContext.scope)' in reader, 'credential generation checked at operation time')
check(reader.index('<ReaderSmartActions') < reader.index('<VStack key="reader-body"'), 'actions above body but outside renderer')
check('preview showRich={rich} remoteImages={false}' in preview, 'fixture remote IO guards')
check('new WebView' not in ui and 'RichMailBody' not in ui, 'no extra webview for actions')
check('当前账户' not in engine, 'no hidden account store lookup')
for label in ['验证码可能已过期', '目标域名', '剪贴板隐私']:
    check(label in ui, 'visible caution: ' + label)
for old in ['qa-reader-navigation-contracts.py', 'qa-reader-layout-contracts.py', 'qa-reader-error-contracts.py']:
    check((ROOT / old).exists(), 'existing regression remains present')
print(json.dumps({'passed': True, 'checks': checks, 'suite': 'smart-actions-source-contracts', 'runtime_or_live_io_test': False}, ensure_ascii=False))
