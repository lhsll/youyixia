"""Static reader-performance contracts. Read-only: no app run, network, stores or Keychain.

This does not replace runtime tests. It only guards the two avoidable regressions:
a fixed-interval height poll, and WebViewController construction outside the
outer rich-body lifecycle.
"""
from pathlib import Path
import json

ROOT = Path(__file__).resolve().parent
source = (ROOT / "mail-content.tsx").read_text(encoding="utf-8")
reader = (ROOT / "spark-reader.tsx").read_text(encoding="utf-8")
layout = (ROOT / "rich-layout.ts").read_text(encoding="utf-8")
checks = []


def check(value, name):
    if not value:
        raise AssertionError(name)
    checks.append(name)


check("setInterval(" not in source, "reader no longer polls height on a fixed interval")
check("addScriptMessageHandler('readerLayoutChanged'" in source, "existing observer message handler is installed")
check("callAsyncJavaScript(RICH_LAYOUT_OBSERVER" in source, "fixed observer is installed once after the document exists")
check("}, 12000)" in source and "current.stopLoading()" in source, "bounded hard deadline and final image probe remain")
check("function scheduleCheck(delay = retryDelay)" in source, "only a bounded backoff retry remains before first layout")
check(source.count("new WebViewController") == 1, "single controller construction path")
check(source.index("new WebViewController") < source.index("function RichMailBodyContent"), "controller is owned by the outer rich body")
check("current={current} viewKey={viewKey.current}" in source, "outer controller is passed to the environment reader")
check("richBodyNeedsWebView" in reader and "useMemo(() => safeHtml.hasContent && richBodyNeedsWebView(safeHtml, plainText)" in reader, "reader skips WebView for native-text-equivalent bodies without rescanning each render")
check("readerLayoutChanged" in layout and "ResizeObserver" in layout and "addEventListener('toggle'" in layout, "observer still covers resize, image and fold changes")
print(json.dumps({
    "suite": "reader-performance-source-contracts",
    "classification": "static source checks; not native interaction or full typecheck",
    "passed": len(checks),
    "checks": checks,
    "renderedApp": False,
    "liveNetworkRequests": 0,
    "keychainAccesses": 0,
    "storageAccesses": 0,
}, ensure_ascii=False))
