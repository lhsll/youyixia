// Offline only. Uses production serialization and numeric layout validation; no accounts or network.
import { Script } from 'scripting'
import { prepareRichHtml } from './mail-content'
import { htmlToText, plainBody } from './mail/richtext'
import { richLayout, RICH_MAX_HEIGHT, RICH_LAYOUT_PROBE } from './rich-layout'
let assertions = 0
function check(value: unknown, name: string) { if (!value) throw new Error(name); assertions++ }
function body(source: string, remote = false) { return prepareRichHtml(source, remote).document.split('<body>')[1].split('</body>')[0] }
function main() {
  for (const value of [null, undefined, false, 1, 'height', [], {}, { ready: false, height: 300 }, { ready: 1, height: 300 }, { ready: true, height: '300' }, { ready: true, height: NaN }, { ready: true, height: Infinity }, { ready: true, height: 0 }, { ready: true, height: -1 }]) check(richLayout(value) === null, 'reject invalid or not-ready layout metadata')
  check(richLayout({ ready: true, height: .2 })?.height === 44, 'short body keeps nonzero native viewport')
  check(richLayout({ ready: true, height: 190.2 })?.height === 193, 'round up with final-line breathing room')
  check(richLayout({ ready: true, height: 600 })?.height === 602, 'normal mail expands past old 430pt viewport')
  check(richLayout({ ready: true, height: 20000 })?.height === RICH_MAX_HEIGHT, 'pathological content cannot create unbounded native view')
  check(richLayout({ ready: true, height: 20000 })?.capped === true, 'oversized content exposes internal-scroll hint')
  check(richLayout({ ready: true, height: 100 })?.capped === false, 'normal content needs no internal-scroll hint')
  check(richLayout({ ready: true, height: 100, pendingImages: 2 })?.pendingImages === 2 && richLayout({ ready: true, height: 100, pendingImages: -1 }) === null, 'validate only bounded pending-image metadata')
  check(!RICH_LAYOUT_PROBE.includes('return document.body.innerText') && !RICH_LAYOUT_PROBE.includes('messageHandlers') && RICH_LAYOUT_PROBE.includes('naturalWidth') && RICH_LAYOUT_PROBE.includes('textContent'), 'fixed host probe only returns layout metadata and safely labels failed images')
  const styled = prepareRichHtml('<h1>标题</h1><p>第一段</p><blockquote><p>引用</p></blockquote><pre><code>const value = 1</code></pre>').document
  check(styled.includes('font: 17px/1.5 -apple-system') && styled.includes('margin-block: 0 12px'), 'system body type with readable rhythm')
  check(styled.includes('prefers-color-scheme: dark') && styled.includes('--rule:'), 'both themes define table and quote colors')
  check(styled.includes('max-width: 68ch') && styled.includes('display: flow-root'), 'measure is bounded without collapsing top margins')
  const table = body('<table><caption>计划</caption><tr><th colspan="2">标题</th></tr><tr><td>A</td><td>B</td></tr></table><p>表格之后</p>')
  check(table.includes('class="mail-table" role="region"') && table.includes('class="mail-data-table"') && table.includes('</table></div><p>表格之后</p>'), 'semantic data table scroll container stays balanced before following paragraph')
  check(table.includes('colspan="2"'), 'table spans and semantic structure survive')
  const layoutTable = body('<table role="presentation" width="640"><tr><td align="center"><img src="data:image/png;base64,AAAA" width="320" height="180"></td><td>文本</td></tr></table><p>后续</p>')
  check(layoutTable.includes('class="mail-layout-table"') && !layoutTable.includes('class="mail-table"') && !/class="mail-layout-table"[^>]*width=/.test(layoutTable), 'presentation table avoids a data-grid wrapper and sender-controlled width')
  check(layoutTable.includes('width="320"') && layoutTable.includes('height="180"') && !layoutTable.includes('style='), 'pixel dimensions survive without allowing sender CSS')
  check(styled.includes('@media (max-width: 560px)') && styled.includes('.mail-layout-cell { display: block'), 'layout tables stack on narrow mobile viewports without flattening nested data cells')
  const unclosed = body('<p>before</p><table><tr><td>one</td><table><tr><td>nested</td></tr></table><p>after')
  check((unclosed.match(/<table\b/g) || []).length === (unclosed.match(/<\/table>/g) || []).length && unclosed.includes('<p>after') && unclosed.includes('</table></div>'), 'nested or unclosed tables are balanced without swallowing the remainder')
  const active = body('<main id="mail-content"><p class="mail-table" style="color:red" onclick="bad()">正文</p></main><a href="https://example.com">链接</a><img src="file:///x">')
  check((active.match(/id="mail-content"/g) || []).length === 1, 'email cannot replace host measurement root')
  check(!/onclick=|href=|style=|file:\/\//.test(active), 'new styling does not preserve sender attributes')
  check(!active.includes('<script') && !active.includes('<iframe'), 'no active content in serialized body')
  for (const tag of ['script', 'style', 'iframe', 'object', 'svg', 'head', 'template']) {
    check(body(`<p>保留正文</p><${tag}>private-source`).includes('<p>保留正文</p>') && !body(`<p>保留正文</p><${tag}>private-source`).includes('private-source'), 'unclosed inactive block cannot leak its source')
  }
  check(!prepareRichHtml('<script>private-source').hasContent, 'unclosed script-only message chooses native fallback')
  check(body('<p>before</p><script>private-source</script><p>after</p>').includes('<p>before</p><p>after</p>'), 'closed inactive block does not swallow following body')
  check(htmlToText('<p>正文</p><script>private-source') === '正文', 'native fallback also strips unclosed script source')
  check(htmlToText('<style>private-source') === '', 'style-only fallback stays empty')
  check(htmlToText('<p>&#20320;&#x597d; &#8220;Hi&#8221;</p>') === '你好 “Hi”', 'numeric entities decode in fallback text')
  check(htmlToText('<p>&#0;&#xD800;&#1114112;</p>') === '', 'invalid numeric entities cannot produce invalid scalars')
  check(htmlToText('<table><tr><td>one</td><td>two</td></tr></table>') === 'one\ttwo', 'table cell boundaries remain distinguishable in text')
  check(htmlToText('<!-- > private-source --><p>正文</p>') === '正文', 'comments do not leak into fallback')
  check(plainBody({ bodyText: '原生正文', bodyHtml: '<p>另一正文</p>' }) === '原生正文', 'provider text still has priority')
  const safe = prepareRichHtml('<img src="https://example.com/pixel.png"><p dir="rtl">مرحبا</p>', false).document
  check(safe.includes("img-src data:") && !body('<img src="https://example.com/pixel.png">').includes('src='), 'remote image opt-out still prevents requests')
  for (const rule of ["default-src 'none'", "connect-src 'none'", "worker-src 'none'", "form-action 'none'", "base-uri 'none'", "object-src 'none'", "frame-src 'none'"]) check(safe.includes(rule), 'restrictive CSP remains present')
  check(body('<p dir="rtl">مرحبا</p>').includes('dir="rtl"'), 'RTL text retains its explicit direction')
  Script.exit({ suite: 'rich-layout', assertions, passed: true, networkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
try { main() } catch { Script.exit({ suite: 'rich-layout', assertions, passed: false, error: 'rich_layout_regression_failed' }) }
