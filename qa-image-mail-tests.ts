// Synthetic-only tests: no live requests, Keychain, Storage, or file/attachment IO.
import { Script } from 'scripting'
import { Buffer } from 'node:buffer'
import { inlineImageDataUris, normalizeInlineContentId } from './mail-inline-images'
import type { ExternalAttachment } from './external-types'
import { prepareRichHtml } from './mail-content'
import { richLayout } from './rich-layout'
import { landscape } from './qa-image-fixture'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error(label); assertions++ }
function body(html: string, remote = false, inline: Record<string, string> = {}) { return prepareRichHtml(html, remote, inline).document.split('<body>')[1].split('</body>')[0] }
function main() {
  const bytes = new Uint8Array(Buffer.from(landscape.split(',')[1], 'base64'))
  const part = (id = 'logo@example.test'): ExternalAttachment => ({ id, filename: 'image.png', contentType: 'image/png', size: bytes.length, content: bytes, contentId: `<${id}>`, related: true, isInline: true })
  check(normalizeInlineContentId(' <Logo@example.test> ') === 'Logo@example.test', 'CID attachment ID is exact and case preserving')
  check(normalizeInlineContentId('CID:Logo%40example.test') === 'Logo@example.test', 'decode only CID URL references')
  check(normalizeInlineContentId('<literal%40name>') === 'literal%40name', 'raw Content-ID is not URI decoded')
  for (const id of ['cid:%zz', 'cid:%0ax', '<one two>', '<bad', 'x'.repeat(513), '']) check(normalizeInlineContentId(id) === '', 'invalid CID is rejected')
  check(Object.keys(inlineImageDataUris(undefined)).length === 0, 'no attachments produces no image source')
  const map = inlineImageDataUris([part()])
  check(map['logo@example.test'] === landscape, 'unique related in-memory PNG becomes a data URI')
  check(Object.keys(inlineImageDataUris([part(), part()])).length === 0, 'duplicate CID is ambiguous')
  check(Object.keys(inlineImageDataUris([part(), { ...part(), related: false }])).length === 0, 'duplicate ordinary attachment also prevents ambiguous matching')
  check(Object.keys(inlineImageDataUris([{ ...part(), related: false }])).length === 0, 'ordinary attachment cannot be displayed implicitly')
  check(Object.keys(inlineImageDataUris([{ ...part(), content: undefined }])).length === 0, 'no bytes triggers no download')
  check(Object.keys(inlineImageDataUris([{ ...part(), size: bytes.length + 1 }])).length === 0, 'declared and actual image size must match')
  check(Object.keys(inlineImageDataUris([{ ...part(), contentType: 'image/svg+xml' }])).length === 0, 'SVG MIME cannot enter CID map')
  const spoof = new TextEncoder().encode('<svg><script>bad()</script></svg>')
  check(Object.keys(inlineImageDataUris([{ ...part(), content: spoof, size: spoof.length }])).length === 0, 'fake PNG is rejected by bitmap signature')
  const oversized = new Uint8Array(1024 * 1024 + 1); oversized.set(bytes.subarray(0, 8))
  check(Object.keys(inlineImageDataUris([{ ...part(), content: oversized, size: oversized.length }])).length === 0, 'single image byte limit')
  const half = new Uint8Array(600 * 1024); half.set(bytes.subarray(0, 8))
  check(Object.keys(inlineImageDataUris([{ ...part('a'), content: half, size: half.length }, { ...part('b'), content: half, size: half.length }])).length === 1, 'total decoded byte budget')
  check(Object.keys(inlineImageDataUris(Array.from({ length: 60 }, (_, i) => part(String(i))))).length === 48, 'bounded inline image count')
  check(prepareRichHtml('<img src="cid:logo%40example.test">', false, map).imageCount === 1, 'CID works with remote loading disabled')
  check(prepareRichHtml('<img src="cid:Logo%40example.test">', false, map).imageCount === 0, 'CID lookup never confuses differently cased IDs')
  check(!body('<img src="https://example.test/photo" alt="景色">').includes('src=') && body('<img src="https://example.test/photo" alt="景色">').includes('景色'), 'remote opt-out keeps an explanatory image label and no URL')
  for (const src of ['http://example.test/x', 'file:///private/x', 'javascript:bad()', 'data:image/svg+xml;base64,PHN2Zz4=', '//example.test/x']) check(!body(`<img src="${src}">`, true).includes('src='), 'forbidden source remains blocked')
  check(!body('<img src="cid:logo" alt="&quot;&gt;&lt;script&gt;">', false).includes('<script>'), 'alt text is escaped rather than inserted as markup')
  const sized = body(`<img src="${landscape}" width="72" height="29" style="width:99999px;background:url(https://example.test/leak)" onclick="bad()">`)
  check(sized.includes('width="72"') && sized.includes('height="29"') && sized.includes('mail-image-inline') && !/style=|onclick=|example.test/.test(sized), 'small image dimensions survive without sender CSS or events')
  check(body(`<img src="${landscape}" style="width:80px;height:32px;position:fixed">`).includes('width="80"'), 'only bounded pixel dimensions are extracted from CSS')
  check(!body(`<img src="${landscape}" width="99999" height="99999">`).includes('width='), 'oversized declared image dimensions are dropped')
  check(prepareRichHtml('<img src="https://example.test/pixel" width="1" height="1">', true).imageCount === 0, 'declared pixel beacon is not promoted into reader content')
  check(body('<table role="presentation"><tr><td>Image</td><td>Text</td></tr></table>').includes('mail-layout-cell'), 'presentation tables receive their own mobile layout classes')
  check(body('<table><tr><td>A</td><td>B</td></tr></table>').includes('mail-data-table'), 'unmarked table stays semantic data by default')
  const expansion = prepareRichHtml(Array.from({ length: 900 }, () => '<img src="cid:logo@example.test">').join(''), false, map)
  check(expansion.document.length < 3 * 1024 * 1024 && expansion.imagePlaceholderCount > 0, 'repeated CID references cannot expand into unbounded HTML')
  for (const pendingImages of [-1, NaN, Infinity, '2', .5, 10001]) check(richLayout({ ready: true, height: 200, pendingImages }) === null, 'invalid pending image metadata is rejected')
  Script.exit({ suite: 'image-mail', passed: true, assertions, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
try { main() } catch (error) { Script.exit({ suite: 'image-mail', passed: false, assertions, failure: error instanceof Error ? error.message : 'image_test_failed' }) }
