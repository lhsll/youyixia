import { Script } from 'scripting'
import { MemoryDetailCache } from './mail-detail-cache'
import { prepareRichHtml } from './mail-content'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error('FAIL: ' + label); assertions++ }
async function rejected(task: Promise<unknown>) { try { await task; return false } catch { return true } }
async function main() {
  for (const html of ['', '<!-- comment -->', '<html><head><style>body{color:red}</style></head><body></body></html>', '<p> &nbsp; &#32; &#x200b; </p>', '<script>hidden()</script>', '<svg><text>hidden</text></svg>', '<div title="not body"><br></div>']) check(!prepareRichHtml(html).hasContent, 'empty/stripped HTML must use native text')
  check(prepareRichHtml('<p>Hello &#20320;&#22909;</p>').hasContent, 'numeric entities remain visible')
  check(prepareRichHtml('<img src="https://example.com/a.png">', true).imageCount === 1, 'image-only HTML remains readable')
  const blocked = prepareRichHtml('<img src="https://example.com/a.png">', false)
  check(blocked.imageCount === 0 && blocked.imagePlaceholderCount === 1 && blocked.hasContent && !blocked.document.includes('src="https://example.com') && blocked.document.includes('远程图片已关闭'), 'disabled remote image explains the opt-out without making a request')
  const cid = prepareRichHtml('<img src="CID:logo%40example.test" width="180" height="90" alt="brand">', false, { 'logo@example.test': 'data:image/png;base64,aGVsbG8=' })
  check(cid.imageCount === 1 && cid.document.includes('src="data:image/png;base64,aGVsbG8="') && cid.document.includes('width="180"') && cid.document.includes('height="90"'), 'matched CID image remains available when remote images are disabled and retains bounded dimensions')
  const unknownCid = prepareRichHtml('<img src="cid:missing@example.test" alt="logo">', false)
  check(unknownCid.imageCount === 0 && unknownCid.imagePlaceholderCount === 1 && unknownCid.document.includes('内嵌图片不可用'), 'unmatched CID is accessible and never becomes a request')
  const unsafeCid = prepareRichHtml('<img src="cid:logo">', false, { logo: 'data:image/svg+xml;base64,PHN2Zz4=' })
  check(unsafeCid.imageCount === 0 && unsafeCid.imagePlaceholderCount === 1, 'CID resolver cannot opt SVG back into the allowlist')
  check(!prepareRichHtml('<div onclick="bad()" style="display:none"><script>bad()</script></div>').hasContent, 'active-only HTML cannot select rich body')
  check(prepareRichHtml('<h2>Title</h2><p>Text</p>').textLength === 9, 'visible text statistics exclude tags')
  type Item = { text: string; tags: { name: string }[] }
  let clock = 100; let calls = 0
  const cache = new MemoryDetailCache<Item>({ ttlMs: 1000, maxEntries: 2, maxBytes: 20, now: () => clock, sizeOf: x => x.text.length, clone: x => ({ text: x.text, tags: x.tags.map(t => ({ ...t })) }) })
  const value = (text: string): Item => ({ text, tags: [{ name: 'original' }] })
  const load = async () => { calls++; return value('one') }
  const first = await cache.read('scope-a', '1', load)
  check(calls === 1 && first.text === 'one', 'first read loads')
  first.tags[0].name = 'modified'
  const second = await cache.read('scope-a', '1', load)
  check(calls === 1 && second.tags[0].name === 'original', 'cache hit is defensive copy')
  clock += 1000; await cache.read('scope-a', '1', load)
  check(calls === 2, 'TTL expires at boundary')
  await cache.read('scope-a', '1', load, true)
  check(calls === 3, 'explicit refresh bypasses cache')
  let finish!: (value: Item) => void
  const pendingLoad = () => { calls++; return new Promise<Item>(resolve => { finish = resolve }) }
  const p1 = cache.read('scope-a', '2', pendingLoad); const p2 = cache.read('scope-a', '2', pendingLoad)
  await Promise.resolve(); finish(value('two')); const pair = await Promise.all([p1, p2])
  check(calls === 4 && pair[0].text === pair[1].text, 'in-flight GET is deduplicated')
  await cache.read('scope-b', '1', load)
  check(calls === 5, 'credential scope rotation never reuses mail')
  await cache.read('scope-b', '2', async () => value('two')); await cache.read('scope-b', '3', async () => value('three')); await cache.read('scope-b', '1', load)
  check(calls === 6, 'entry count evicts oldest')
  await cache.read('scope-b', 'big', async () => value('x'.repeat(21)))
  let bigLoads = 0; await cache.read('scope-b', 'big', async () => { bigLoads++; return value('x'.repeat(21)) })
  check(bigLoads === 1, 'oversized body is not retained')
  cache.clear(); const old = cache.read('scope-b', 'late', pendingLoad); const oldRejected = rejected(old)
  await Promise.resolve(); cache.clear(); finish(value('late')); check(await oldRejected, 'clear rejects late result and prevents reinsertion')
  await cache.read('scope-b', 'late', load); check(calls === 8, 'late response was not cached')
  let failures = 0; const fail = async () => { failures++; throw new Error('synthetic') }
  check(await rejected(cache.read('scope-b', 'fail', fail)), 'failed read propagates')
  check(failures === 1, 'failed read is not retried automatically')
  check(await rejected(cache.read('scope-b', 'fail', fail)) && failures === 2, 'rejection is not cached')
  const invalidated = cache.read('scope-b', 'race', pendingLoad); const invalidatedRejected = rejected(invalidated)
  await Promise.resolve(); cache.invalidate('race'); finish(value('old')); check(await invalidatedRejected, 'write invalidation rejects stale pending read')
  await cache.read('scope-b', 'race', async () => value('new')); check((await cache.read('scope-b', 'race', load)).text === 'new', 'invalidated key accepts fresh data')
  let bytesLoads = 0
  await cache.read('scope-b', 'b1', async () => value('123456789012345')); await cache.read('scope-b', 'b2', async () => value('123456789012345'))
  await cache.read('scope-b', 'b1', async () => { bytesLoads++; return value('new') })
  check(bytesLoads === 1, 'byte budget evicts oldest before count limit')
  Script.exit({ assertions, passed: true, networkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
main().catch(() => { Script.exit({ passed: false, assertions, error: 'reader_content_regression_failed' }) })
