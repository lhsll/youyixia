import { prepareRichHtml } from './mail-content'
import type { RichDocument } from './mail-content'
import type { CacheMeta } from './encrypted-mail-cache'
import { cachedValue, cacheValue, cacheGeneration } from './mail-cache-bridge'
export const CURRENT_RENDER_VERSION = 3
export type ReaderRenderContext = { scope: string; id: string; generation: string; meta?: CacheMeta }
export interface RenderCacheIO {
  generation(scope: string): string
  read(scope: string, id: string): Promise<unknown>
  write(scope: string, id: string, value: unknown, meta: CacheMeta, generation: string): Promise<unknown>
  hash(value: string): string
}
export function renderInput(html: string, remote: boolean, inline: Record<string, string>): string {
  return JSON.stringify([CURRENT_RENDER_VERSION, html, remote, Object.keys(inline).sort().map(key => [key, inline[key]])])
}
function valid(value: any, fingerprint: string): value is { version: number; fingerprint: string; rich: RichDocument } {
  if (!value || value.version !== CURRENT_RENDER_VERSION || value.fingerprint !== fingerprint || !value.rich || typeof value.rich.document !== 'string' || value.rich.document.length > 4 * 1024 * 1024 || !value.rich.document.startsWith('<!doctype html>')) return false
  const rich = value.rich
  return typeof rich.hasContent === 'boolean' && ['textLength','imageCount','imagePlaceholderCount','remoteImageCount','foldCount'].every(key => Number.isSafeInteger(rich[key]) && rich[key] >= 0 && rich[key] <= 10 * 1024 * 1024)
}
export async function prepareCachedRichDocument(context: ReaderRenderContext | undefined, html: string, remote = false, inline: Record<string, string> = {}, io: RenderCacheIO = nativeIO): Promise<RichDocument> {
  html = typeof html === 'string' ? html : ''
  inline = inline && typeof inline === 'object' && !Array.isArray(inline) ? inline : {}
  const clean = () => prepareRichHtml(html, remote, inline)
  // Plain-only/loading messages have no derived HTML to persist.
  if (!html.trim() || !context?.scope || !context.id || context.generation !== io.generation(context.scope) || html.length > 1024 * 1024) return clean()
  let fingerprint: string
  try { const input = renderInput(html, remote, inline); if (input.length > 3 * 1024 * 1024) return clean(); fingerprint = io.hash(input) } catch { return clean() }
  try {
    const stored = await io.read(context.scope, context.id)
    if (context.generation !== io.generation(context.scope)) return clean()
    if (valid(stored, fingerprint)) return stored.rich
  } catch { /* encryption/cache errors never prevent a fresh safe rendering */ }
  const rich = clean()
  if (context.generation === io.generation(context.scope) && rich.document.length <= 3 * 1024 * 1024) {
    // Rebuildable derived data, not a sync checkpoint. Display the already-safe
    // document without waiting for encryption, the write queue or disk. Native
    // cacheValue still checks this captured generation inside its queued write.
    try { void io.write(context.scope, context.id, { version: CURRENT_RENDER_VERSION, fingerprint, rich }, context.meta || {}, context.generation).catch(() => {}) } catch {}
  }
  return rich
}
const nativeIO: RenderCacheIO = {
  generation: cacheGeneration,
  read: (scope,id) => cachedValue(scope,id,'render'),
  write: (scope,id,value,meta,generation) => cacheValue(scope,id,'render',value,meta,generation),
  hash: value => { const data = Data.fromRawString(value); if (!data) throw new Error('render encoding'); return Crypto.sha256(data).toHexString() },
}
