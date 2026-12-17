import { Buffer } from 'node:buffer'
import type { ExternalAttachment } from './external-types'

const INLINE_IMAGE_BYTE_LIMIT = 1024 * 1024
const INLINE_IMAGE_COUNT_LIMIT = 48
// Metadata sentinel: a known invisible CID must not reappear as a missing-image placeholder.
export const HIDDEN_INLINE_IMAGE_SOURCE = 'seek-mail:hidden-image'
/** Exact Content-ID lookup; only cid: URI references are percent-decoded. */
export function normalizeInlineContentId(value: string): string {
  let id = typeof value === 'string' ? value.trim() : ''
  if (/^cid:/i.test(id)) {
    try { id = decodeURIComponent(id.slice(4)) } catch { return '' }
  }
  if (id.startsWith('<') && id.endsWith('>')) id = id.slice(1, -1)
  if (!id || id.length > 512 || /[\u0000-\u0020\u007f<>]/.test(id)) return ''
  return id
}
function isBitmap(content: Uint8Array, mime: string): boolean {
  const starts = (...bytes: number[]) => bytes.every((byte, index) => content[index] === byte)
  if (mime === 'image/png') return starts(137, 80, 78, 71, 13, 10, 26, 10)
  if (mime === 'image/jpeg') return starts(255, 216, 255)
  if (mime === 'image/gif') return starts(71, 73, 70, 56) && [55, 57].includes(content[4]) && content[5] === 97
  return mime === 'image/webp' && starts(82, 73, 70, 70) && content[8] === 87 && content[9] === 69 && content[10] === 66 && content[11] === 80
}
/** Header-only metadata; never instantiate UIImage or fully decode an untrusted bitmap. */
export function bitmapPixelSize(bytes: Uint8Array, mime: string): { width: number; height: number } | undefined {
  const u16 = (at: number) => bytes[at] * 256 + bytes[at + 1]
  const u32 = (at: number) => bytes[at] * 16777216 + bytes[at + 1] * 65536 + bytes[at + 2] * 256 + bytes[at + 3]
  let width = 0, height = 0
  if (mime === 'image/png' && bytes.length >= 24 && isBitmap(bytes, mime)) { width = u32(16); height = u32(20) }
  else if (mime === 'image/gif' && bytes.length >= 10 && isBitmap(bytes, mime)) { width = bytes[6] + bytes[7] * 256; height = bytes[8] + bytes[9] * 256 }
  else if (mime === 'image/jpeg' && isBitmap(bytes, mime)) {
    let at = 2, segments = 0
    while (at + 4 <= bytes.length && segments++ < 512) {
      if (bytes[at] !== 255) break
      const marker = bytes[at + 1]
      if (marker === 216 || marker === 217 || marker === 218) break
      const length = u16(at + 2)
      if (length < 2 || at + 2 + length > bytes.length) break
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && length >= 7) { height = u16(at + 5); width = u16(at + 7); break }
      at += 2 + length
    }
  } else if (mime === 'image/webp' && bytes.length >= 30 && isBitmap(bytes, mime) && String.fromCharCode(...bytes.slice(12, 16)) === 'VP8X') {
    width = 1 + bytes[24] + bytes[25] * 256 + bytes[26] * 65536; height = 1 + bytes[27] + bytes[28] * 256 + bytes[29] * 65536
  }
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 ? { width, height } : undefined
}
export function dataUriPixelSize(value: string): { width: number; height: number } | undefined {
  if (typeof value !== 'string' || value.length > 1_400_000) return undefined
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z0-9+/=\s]+)$/i.exec(value)
  if (!match) return undefined
  try { return bitmapPixelSize(new Uint8Array(Buffer.from(match[2].slice(0, 65536), 'base64')), match[1].toLowerCase()) } catch { return undefined }
}
/** Only unique, related, byte-checked in-memory bitmaps become bounded data URLs. No IO. */
export function inlineImageDataUris(attachments: readonly ExternalAttachment[] | undefined): Record<string, string> {
  const result: Record<string, string> = Object.create(null)
  const groups = new Map<string, ExternalAttachment | null>()
  for (const attachment of attachments || []) {
    const id = normalizeInlineContentId(attachment.contentId || '')
    if (id) groups.set(id, groups.has(id) ? null : attachment)
  }
  let totalBytes = 0
  let count = 0
  for (const [id, attachment] of groups) {
    if (!attachment || attachment.related !== true) continue
    const content = attachment.content
    const mime = attachment.contentType.trim().toLowerCase()
    if (!(content instanceof Uint8Array) || !content.byteLength || attachment.size !== content.byteLength || !isBitmap(content, mime)) continue
    const size = bitmapPixelSize(content, mime)
    if (size && (size.width <= 3 || size.height <= 3)) { result[id] = HIDDEN_INLINE_IMAGE_SOURCE; continue }
    if (size && (size.width > 16384 || size.height > 16384 || size.width * size.height > 24_000_000)) continue
    if (count >= INLINE_IMAGE_COUNT_LIMIT || content.byteLength > INLINE_IMAGE_BYTE_LIMIT || totalBytes + content.byteLength > INLINE_IMAGE_BYTE_LIMIT) continue
    totalBytes += content.byteLength; count++
    result[id] = `data:${mime};base64,${Buffer.from(content).toString('base64')}`
  }
  return result
}
