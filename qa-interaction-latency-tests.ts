// Controlled, synthetic IO only. A held write tests dependency ordering, not device FPS.
import { Script } from 'scripting'
import { prepareCachedRichDocument, CURRENT_RENDER_VERSION } from './mail-render-cache'
import type { RenderCacheIO, ReaderRenderContext } from './mail-render-cache'
import { groupInboxItems } from './inbox-presentation'
import type { UnifiedMail } from './aggregate-inbox'
let assertions = 0
function check(value: unknown, name: string) { if (!value) throw new Error(name); assertions++ }
async function main() {
  const context: ReaderRenderContext = { scope: 'synthetic-latency', id: '1', generation: '1' }
  const hash = (input: string) => String(input.length) + ':' + input
  let reads = 0, writes = 0, release!: () => void, record: any
  const held = new Promise<void>(resolve => { release = resolve })
  const io: RenderCacheIO = { generation: () => '1', hash, read: async () => { reads++; return undefined }, write: async (_scope, _id, value) => { writes++; await held; record = value } }
  let timeout: ReturnType<typeof setTimeout> | undefined
  const preparing = prepareCachedRichDocument(context, '<p><strong>Ready before disk</strong></p><script>bad()</script>', false, {}, io)
  try {
    const result = await Promise.race([preparing, new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 50) })])
    check(result !== null, 'prepared document resolves while the optional disk write is held')
    check(result!.hasContent && result!.document.includes('Ready before disk'), 'ready content is intact')
    check(!result!.document.includes('<script'), 'detaching persistence never bypasses sanitizer')
    check(reads === 1 && writes === 1 && record === undefined, 'write has started but is not required for display')
  } finally { if (timeout !== undefined) clearTimeout(timeout); release(); await preparing }
  await held; await Promise.resolve()
  check(record?.version === CURRENT_RENDER_VERSION, 'optional write may still finish after display')

  reads = 0; writes = 0
  const counting: RenderCacheIO = { ...io, read: async () => { reads++; return undefined }, write: async () => { writes++ } }
  const empty = await prepareCachedRichDocument(context, '  \n\t ', false, {}, counting)
  check(!empty.hasContent && reads === 0 && writes === 0, 'empty HTML uses native text without render-cache IO')
  const stale: RenderCacheIO = { ...counting, generation: () => '2' }
  check((await prepareCachedRichDocument(context, '<p>Stale safe</p>', false, {}, stale)).hasContent && reads === 0 && writes === 0, 'stale context only sanitizes, never reinserts')
  let epoch = '1'
  const invalidated: RenderCacheIO = { ...counting, generation: () => epoch, read: async () => { epoch = '2'; return undefined } }
  await prepareCachedRichDocument(context, '<p>Changed during read</p>', false, {}, invalidated)
  check(writes === 0, 'generation change during cache read prevents a queued write')
  const brokenRead: RenderCacheIO = { ...counting, read: async () => { throw new Error('synthetic cache read') }, write: async () => { throw new Error('synthetic cache write') } }
  check((await prepareCachedRichDocument(context, '<p>Fresh safe fallback</p>', false, {}, brokenRead)).hasContent, 'asynchronous cache failures cannot block readable fallback')
  const syncThrow: RenderCacheIO = { ...counting, write: () => { throw new Error('synthetic synchronous write') } }
  check((await prepareCachedRichDocument(context, '<p>Synchronous fallback</p>', false, {}, syncThrow)).hasContent, 'synchronous persistence failure is also isolated')
  const hit: RenderCacheIO = { ...counting, hash: () => 'match', read: async () => ({ version: CURRENT_RENDER_VERSION, fingerprint: 'match', rich: record.rich }) }
  writes = 0
  check((await prepareCachedRichDocument(context, '<p>Already prepared</p>', false, {}, hit)) === record.rich && writes === 0, 'valid derived cache hit does not queue another write')

  // Many sparse days plus out-of-order reappearances: no mutation, loss or accidental per-row group.
  const seed: UnifiedMail = { key: '', sourceId: 'seek:1', sourceKind: 'seek', provider: 'seek', mailboxId: 1, accountLabel: 'Synthetic', folderId: 'inbox', messageId: '', subject: '', fromAddress: 'a@example.test', snippet: '', isRead: false, isFlagged: false }
  const items = Array.from({ length: 2400 }, (_, index) => ({ ...seed, key: String(index), messageId: String(index), receivedAt: new Date(2026, 11, 6 - index % 1200, 12).toISOString() }))
  const groups = groupInboxItems(items, 'all', new Date(2026, 11, 6, 19))
  check(groups.length === 1200, 'sparse history produces one group per local day')
  check(groups.every((group, index) => group.items[0] === items[index] && group.items[1] === items[index + 1200]), 'repeated dates reuse first group in original item order')
  check(groups[0].title === '今天' && groups[1].title === '昨天', 'linear grouping retains local day labels')
  check(items.every((item, index) => item.key === String(index)), 'grouping never reorders its input')
  const stars = [{ ...items[0], isFlagged: true }, items[1], { ...items[1200], isFlagged: true }]
  const emphasized = groupInboxItems(stars, 'all', new Date(2026, 11, 6, 19), false, true)
  check(emphasized.length === 2 && emphasized[0].id === 'starred' && emphasized[0].items.length === 2 && emphasized[1].items[0] === stars[1], 'star emphasis stays presentation-only without duplicate dates')
  Script.exit({ suite: 'interaction-latency', passed: true, assertions, classification: 'controlled dependency ordering and pure presentation; not FPS or real-mail latency', liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
}
main().catch(error => Script.exit({ suite: 'interaction-latency', passed: false, assertions, failure: error instanceof Error ? error.message : 'failed' }))
