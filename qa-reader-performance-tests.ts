// Synthetic-only reader performance regression. No native stores, network, model or Keychain access.
import { Script } from 'scripting'
import { prepareRichHtml, richBodyNeedsWebView } from './mail-content'
import { RICH_LAYOUT_OBSERVER } from './rich-layout'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error(label); assertions++ }
function main() {
  const simple = prepareRichHtml('<p>第一段</p><div>第二段<br>第三行</div><span>尾部</span>')
  check(simple.hasContent, 'plain-equivalent document still has readable content')
  check(!richBodyNeedsWebView(simple, '第一段\n第二段\n第三行\n尾部'), 'paragraph/div/br/span body reuses native text instead of a WebView')
  check(!richBodyNeedsWebView(simple, '第一段\n\n第二段\n第三行\n尾部'), 'extra native blank lines do not force a WebView')
  check(richBodyNeedsWebView(simple, '第一段\n第二段\n第三行\n尾部\n额外的原生内容'), 'different native text keeps the WebView rather than dropping content')
  check(richBodyNeedsWebView(simple, ''), 'missing native text keeps the WebView')
  check(!richBodyNeedsWebView(prepareRichHtml(''), ''), 'empty document never asks for a WebView')
  check(richBodyNeedsWebView(prepareRichHtml('<p><strong>重点</strong></p>'), '重点'), 'inline emphasis keeps the WebView')
  check(richBodyNeedsWebView(prepareRichHtml('<p>a</p><ul><li>b</li></ul>'), 'a\nb'), 'lists keep the WebView')
  check(richBodyNeedsWebView(prepareRichHtml('<p dir="rtl">مرحبا</p>'), 'مرحبا'), 'explicit direction keeps the WebView')
  check(richBodyNeedsWebView(prepareRichHtml('<p title="hint">a</p>'), 'a'), 'tooltip metadata keeps the WebView')
  check(richBodyNeedsWebView(prepareRichHtml('<p>a</p><hr><p>b</p>'), 'a\nb'), 'rules keep the WebView')
  check(richBodyNeedsWebView(prepareRichHtml('<img src="https://images.example.test/a.png" width="24" height="24">', false), 'a'), 'image placeholders keep the WebView')
  check(richBodyNeedsWebView(prepareRichHtml('<p>Now</p><blockquote>Old</blockquote>'), 'Now\nOld'), 'folded history keeps the WebView and its observer-driven remeasure')
  check(RICH_LAYOUT_OBSERVER.includes('messageHandlers.readerLayoutChanged') && RICH_LAYOUT_OBSERVER.includes('ResizeObserver') && RICH_LAYOUT_OBSERVER.includes("addEventListener('toggle'"), 'existing observer remains the sole ordinary height signal')
  Script.exit({ suite: 'reader-performance', passed: true, assertions, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, modelCalls: 0 })
}
try { main() } catch (error) { Script.exit({ suite: 'reader-performance', passed: false, assertions, error: error instanceof Error ? error.message : 'failed' }) }
