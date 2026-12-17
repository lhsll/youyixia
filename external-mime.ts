import { Buffer } from 'node:buffer'
import { ExternalAttachment, ExternalMailError, ExternalMessage, EXTERNAL_MAIL_LIMIT } from './external-types'
declare const require: (name: string) => any
const PostalMime = require('postal-mime').default || require('postal-mime')

const MAX_HEADER_BYTES = 256 * 1024
const MAX_MIME_DEPTH = 32
function safeString(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  return value.slice(0, limit).replace(/[\x00\r]/g, '')
}
function addressList(value: any): string | undefined {
  const list = Array.isArray(value) ? value : value ? [value] : []
  const result = list.map(item => typeof item?.address === 'string' ? item.address : '').filter(Boolean)
  return result.length ? result.join(', ').slice(0, 2048) : undefined
}
function supportedCharset(value: string): boolean { return /^(?:utf-?8|us-ascii|ascii)$/i.test(value.trim().replace(/^['"]|['"]$/g, '')) }
function inspectMimeHeaders(raw: Uint8Array): { subjectUnsupported: boolean; fromNameUnsupported: boolean; bodyCharsetUnsupported: boolean } {
  const result = { subjectUnsupported: false, fromNameUnsupported: false, bodyCharsetUnsupported: false }
  let inHeaders = true; let lineStart = 0; let blockStart = 0
  const inspectBlock = (end: number) => {
    if (end - blockStart > MAX_HEADER_BYTES) return
    const headers = parseHeaderFields(raw.subarray(blockStart, end))
    const isUnsupportedWord = (value: string) => {
      for (const match of value.matchAll(/=\?([^?\s]+)\?[bq]\?[^?]*\?=/gi)) if (!supportedCharset(match[1])) return true
      return false
    }
    if (isUnsupportedWord(headers.subject || '')) result.subjectUnsupported = true
    if (isUnsupportedWord(headers.from || '')) result.fromNameUnsupported = true
    if (/^text\//i.test(headers['content-type'] || '')) {
      const charset = /\bcharset\s*=\s*([^;\s]+)/i.exec(headers['content-type'] || '')?.[1]
      if (charset && !supportedCharset(charset)) result.bodyCharsetUnsupported = true
    }
  }
  for (let i = 0; i <= raw.byteLength; i++) {
    if (i < raw.byteLength && raw[i] !== 10) continue
    const end = i > lineStart && raw[i - 1] === 13 ? i - 1 : i
    const length = end - lineStart
    if (inHeaders) {
      if (length === 0) { inspectBlock(lineStart); inHeaders = false }
    } else if (length >= 2 && raw[lineStart] === 45 && raw[lineStart + 1] === 45) {
      inHeaders = true; blockStart = i + 1
    }
    lineStart = i + 1
  }
  return result
}
function normalizeMimeDate(value: unknown): string | undefined {
  if (value instanceof Date) return isNaN(value.getTime()) ? undefined : value.toISOString()
  if (typeof value !== 'string' || !value.trim()) return undefined
  const date = new Date(value)
  return isNaN(date.getTime()) ? undefined : date.toISOString()
}
export async function parseMimeMessage(raw: Uint8Array, folderId: string, id: string, flags: { isRead: boolean; isFlagged: boolean } = { isRead: false, isFlagged: false }): Promise<ExternalMessage> {
  if (!(raw instanceof Uint8Array) || raw.byteLength === 0 || raw.byteLength > EXTERNAL_MAIL_LIMIT) throw new ExternalMailError('too-large', '邮件原文超过 8 MiB 的安全上限，已停止解析。')
  let headerEnd = -1
  for (let i = 0; i < Math.min(raw.byteLength - 3, MAX_HEADER_BYTES); i++) {
    if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) { headerEnd = i; break }
  }
  if (headerEnd < 0 && raw.byteLength > MAX_HEADER_BYTES) throw new ExternalMailError('protocol', '邮件头超过安全上限，已停止解析。')
  try {
    const encoding = inspectMimeHeaders(raw)
    const parser = new PostalMime({ maxNestingDepth: MAX_MIME_DEPTH, maxHeadersSize: MAX_HEADER_BYTES })
    const parsed = await parser.parse(raw)
    const attachments: ExternalAttachment[] = []
    for (let index = 0; index < (Array.isArray(parsed.attachments) ? parsed.attachments.length : 0); index++) {
      const part = parsed.attachments[index]
      const content = part?.content instanceof Uint8Array ? part.content : part?.content ? new Uint8Array(part.content) : new Uint8Array(0)
      if (content.byteLength > EXTERNAL_MAIL_LIMIT || attachments.reduce((sum, a) => sum + (a.size || 0), 0) + content.byteLength > EXTERNAL_MAIL_LIMIT) throw new ExternalMailError('too-large', '邮件附件总大小超过 8 MiB 的安全上限。')
      attachments.push({ id: String(index), filename: safeString(part.filename, 255) || `attachment-${index + 1}`, contentType: safeString(part.mimeType, 160) || 'application/octet-stream', size: content.byteLength, content, isInline: String(part.disposition || '').toLowerCase() === 'inline', contentId: typeof part.contentId === 'string' && part.contentId.length <= 512 ? part.contentId : undefined, related: part.related === true })
    }
    const from = parsed.from
    const unsupportedBody = encoding.bodyCharsetUnsupported ? '（正文字符集暂不支持，已避免乱码显示。）' : undefined
    const textBody = unsupportedBody || (typeof parsed.text === 'string' ? parsed.text.slice(0, EXTERNAL_MAIL_LIMIT) : undefined)
    const subject = encoding.subjectUnsupported ? '（主题字符集暂不支持）' : safeString(parsed.subject, 2048)
    return {
      id, folderId, fromAddress: safeString(from?.address, 320), fromName: encoding.fromNameUnsupported ? '（发件人名称字符集暂不支持）' : safeString(from?.name, 256) || undefined,
      toAddress: addressList(parsed.to), subject, receivedAt: normalizeMimeDate(parsed.date),
      snippet: safeString(textBody || subject, 4096).replace(/\s+/g, ' ').slice(0, 500),
      bodyText: textBody,
      bodyHtml: unsupportedBody ? undefined : typeof parsed.html === 'string' ? parsed.html.slice(0, EXTERNAL_MAIL_LIMIT) : undefined,
      isRead: flags.isRead, isFlagged: flags.isFlagged, hasAttachments: attachments.length > 0, attachments,
    }
  } catch (error) {
    if (error instanceof ExternalMailError) throw error
    throw new ExternalMailError('protocol', '邮件格式无法解析；原文已丢弃，不会写入本地文件。')
  }
}
// ---- IMAP BODYSTRUCTURE (RFC 3501 7.4.2) -----------------------------------
// Parsed from one server-generated parenthesized expression. This module never
// fetches anything; the IMAP adapter decides which sections to request.
export interface ImapBodyPart {
  section: string
  type: string
  subtype: string
  params: Record<string, string>
  id?: string
  encoding: string
  octets: number
  lines?: number
  disposition: 'inline' | 'attachment' | ''
  filename?: string
  contentId?: string
  /** Metadata hint only; partial bodies never carry inline image bytes. */
  related: boolean
  multipart: boolean
  children: ImapBodyPart[]
}
export interface ImapBodyStructure {
  root: ImapBodyPart
  /** text/plain or text/html leaves that form the displayable body. */
  text: ImapBodyPart[]
  /** Every non-body leaf in document order, including inline images. */
  attachments: ImapBodyPart[]
  textOctets: number
  safe: boolean
  unsupported: string
}
type StructureValue = string | number | null | StructureValue[]
const MAX_BODYSTRUCTURE_CHARS = 64 * 1024
const MAX_BODYSTRUCTURE_DEPTH = 16
const MAX_BODYSTRUCTURE_NODES = 400
const MAX_PARTIAL_TEXT_PARTS = 6
const MAX_PARTIAL_TEXT_BYTES = 2 * 1024 * 1024
const MAX_PARTIAL_ATTACHMENTS = 100
const TEXT_ENCODINGS = new Set(['7BIT', '8BIT', 'BINARY', 'BASE64', 'QUOTED-PRINTABLE'])
function structureValue(input: string, state: { index: number; nodes: number }, depth: number): StructureValue {
  if (depth > MAX_BODYSTRUCTURE_DEPTH || ++state.nodes > MAX_BODYSTRUCTURE_NODES) throw new Error('body_structure_limit')
  while (state.index < input.length && /\s/.test(input[state.index])) state.index++
  if (state.index >= input.length) throw new Error('body_structure_eof')
  const char = input[state.index]
  if (char === '(') {
    state.index++
    const items: StructureValue[] = []
    while (true) {
      while (state.index < input.length && /\s/.test(input[state.index])) state.index++
      if (state.index >= input.length) throw new Error('body_structure_unclosed')
      if (input[state.index] === ')') { state.index++; return items }
      items.push(structureValue(input, state, depth + 1))
      if (items.length > MAX_BODYSTRUCTURE_NODES) throw new Error('body_structure_limit')
    }
  }
  if (char === '"') {
    state.index++
    let value = ''
    while (state.index < input.length) {
      const next = input[state.index++]
      if (next === '\\') { if (state.index >= input.length) throw new Error('body_structure_escape'); value += input[state.index++] }
      else if (next === '"') return value
      else { value += next; if (value.length > 4096) throw new Error('body_structure_string') }
    }
    throw new Error('body_structure_quoted')
  }
  if (char === ')') throw new Error('body_structure_close')
  const start = state.index
  while (state.index < input.length && !/[\s()"]/.test(input[state.index])) state.index++
  const raw = input.slice(start, state.index)
  if (!raw) throw new Error('body_structure_atom')
  // A literal parameter would need protocol-level reconstruction. Treat it as
  // unsupported so the caller can use the bounded full-MIME fallback.
  if (/^\{\d+\+?\}$/.test(raw)) throw new Error('body_structure_literal')
  if (/^NIL$/i.test(raw)) return null
  if (/^\d+$/.test(raw)) { const value = Number(raw); if (!Number.isSafeInteger(value)) throw new Error('body_structure_number'); return value }
  return raw
}
function structureParams(value: StructureValue | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (!Array.isArray(value)) return result
  for (let index = 0; index + 1 < value.length; index += 2) {
    const name = value[index]
    const key = typeof name === 'string' ? name.toUpperCase() : ''
    const item = value[index + 1]
    if (key && typeof item === 'string' && item.length <= 1024) result[key] = item
  }
  return result
}
/** Only metadata that is byte-for-byte compatible with the full MIME parser may
 * enter the fastpath. RFC 2047/2231 names need that parser's decoding and ordering. */
function simplePartFilename(params: Record<string, string>, dispositionParams: Record<string, string>): string | undefined {
  if ([...Object.keys(params), ...Object.keys(dispositionParams)].some(key => /^(?:NAME|FILENAME)\*/i.test(key)) || params.FILENAME) throw new Error('body_structure_filename')
  const filename = dispositionParams.FILENAME || params.NAME
  if (filename && (filename.length > 255 || /[^\x20-\x7e]|=\?/.test(filename))) throw new Error('body_structure_filename')
  return filename || undefined
}
function bodyPart(node: StructureValue[], section: string, depth: number): ImapBodyPart {
  if (depth > MAX_BODYSTRUCTURE_DEPTH || !Array.isArray(node) || !node.length) throw new Error('body_structure_part')
  if (Array.isArray(node[0])) {
    let count = 0
    while (count < node.length && Array.isArray(node[count])) count++
    if (!count || count >= node.length) throw new Error('body_structure_multipart')
    const mediaSubtype = node[count]
    const subtype = typeof mediaSubtype === 'string' ? mediaSubtype.toLowerCase() : ''
    if (!subtype) throw new Error('body_structure_subtype')
    const params = structureParams(node[count + 1])
    const dispositionNode = Array.isArray(node[count + 2]) ? node[count + 2] as StructureValue[] : null
    const disposition = dispositionNode && typeof dispositionNode[0] === 'string' ? dispositionNode[0].toLowerCase() : ''
    const dispositionParams = dispositionNode ? structureParams(dispositionNode[1]) : {}
    const children = node.slice(0, count).map((child, index) => bodyPart(child as StructureValue[], section === '' ? String(index + 1) : section + '.' + String(index + 1), depth + 1))
    return { section: section || '1', type: 'multipart', subtype, params, encoding: '7BIT', octets: 0, disposition: disposition === 'inline' || disposition === 'attachment' ? disposition : '', filename: simplePartFilename(params, dispositionParams), contentId: undefined, related: false, multipart: true, children }
  }
  const type = typeof node[0] === 'string' ? node[0].toLowerCase() : ''
  const subtype = typeof node[1] === 'string' ? node[1].toLowerCase() : ''
  if (!/^[a-z0-9!#$&^_.+\-]+$/.test(type) || !/^[a-z0-9!#$&^_.+\-]+$/.test(subtype)) throw new Error('body_structure_media')
  const params = structureParams(node[2])
  const id = typeof node[3] === 'string' && node[3].length <= 1024 ? node[3] : undefined
  const encoding = typeof node[5] === 'string' ? node[5].toUpperCase() : '7BIT'
  if (typeof node[6] !== 'number' || node[6] < 0) throw new Error('body_structure_octets')
  const octets = node[6]
  const lines = type === 'text' && typeof node[7] === 'number' && node[7] >= 0 ? node[7] : undefined
  // body-type-text / body-type-msg insert a line count; only the extension
  // fields after it are needed here.
  const extensionStart = type === 'message' ? 10 : type === 'text' ? 8 : 7
  const dispositionNode = Array.isArray(node[extensionStart + 1]) ? node[extensionStart + 1] as StructureValue[] : null
  const disposition = dispositionNode && typeof dispositionNode[0] === 'string' ? dispositionNode[0].toLowerCase() : ''
  const dispositionParams = dispositionNode ? structureParams(dispositionNode[1]) : {}
  const filename = simplePartFilename(params, dispositionParams)
  return {
    section: section || '1', type, subtype, params, id, encoding, octets, lines,
    disposition: disposition === 'inline' || disposition === 'attachment' ? disposition : '',
    filename: filename && filename.length <= 255 ? filename : undefined,
    contentId: id, related: disposition === 'inline' && !!id, multipart: false, children: [],
  }
}
/** Strict parser for one BODYSTRUCTURE expression. Throws on literals/limits. */
export function parseImapBodyStructure(input: string): ImapBodyStructure {
  if (typeof input !== 'string' || !input || input.length > MAX_BODYSTRUCTURE_CHARS || input[0] !== '(') throw new Error('body_structure')
  const state = { index: 0, nodes: 0 }
  const node = structureValue(input, state, 0)
  while (state.index < input.length && /\s/.test(input[state.index])) state.index++
  if (state.index !== input.length || !Array.isArray(node)) throw new Error('body_structure_trailing')
  const root = bodyPart(node, '', 0)
  const text: ImapBodyPart[] = []
  const attachments: ImapBodyPart[] = []
  let unsupported = ''
  let nodes = 0
  const walk = (part: ImapBodyPart) => {
    if (++nodes > MAX_BODYSTRUCTURE_NODES) { unsupported = unsupported || 'nodes'; return }
    if (part.type === 'multipart') {
      // Related/CID bodies require their in-memory image bytes. Signed, digest,
      // attached multiparts and other MIME semantics stay with the full parser.
      if (!['mixed', 'alternative'].includes(part.subtype) || part.disposition === 'attachment' || part.filename) unsupported = unsupported || 'multipart'
      for (const child of part.children) walk(child)
      return
    }
    if (part.type === 'message') { unsupported = unsupported || 'message'; attachments.push(part); return }
    if (part.contentId || part.disposition === 'inline') unsupported = unsupported || 'inline'
    if (part.type === 'text' && part.filename) unsupported = unsupported || 'named-text'
    const displayable = part.type === 'text' && (part.subtype === 'plain' || part.subtype === 'html') && part.disposition !== 'attachment' && !part.filename
    if (displayable) text.push(part); else attachments.push(part)
  }
  walk(root)
  let textOctets = 0
  for (const part of text) {
    if (!TEXT_ENCODINGS.has(part.encoding)) unsupported = unsupported || 'encoding'
    if (!Number.isSafeInteger(part.octets) || part.octets < 0 || part.octets > MAX_PARTIAL_TEXT_BYTES) unsupported = unsupported || 'text-size'
    textOctets += part.octets
  }
  // Concatenating multiple alternatives of the same type would differ from
  // PostalMime's choice of body. Prefer the bounded full MIME over changed text.
  if (new Set(text.map(part => part.subtype)).size !== text.length) unsupported = unsupported || 'alternatives'
  if (!text.length) unsupported = unsupported || 'empty-body'
  if (text.length > MAX_PARTIAL_TEXT_PARTS) unsupported = unsupported || 'text-parts'
  if (textOctets > MAX_PARTIAL_TEXT_BYTES) unsupported = unsupported || 'text-bytes'
  if (attachments.length > MAX_PARTIAL_ATTACHMENTS) unsupported = unsupported || 'attachments'
  return { root, text, attachments, textOctets, safe: !unsupported, unsupported }
}
export interface PartialTextPart { part: ImapBodyPart; bytes: Uint8Array }
const PARTIAL_BODY_PLACEHOLDER = '（正文字符集暂不支持，已避免乱码显示。）'
export function decodeHeaderWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_all, charset: string, encoding: string, data: string) => {
    if (!/^(?:utf-?8|us-ascii|ascii)$/i.test(charset.trim())) return '（编码文本暂不支持）'
    try {
      if (encoding.toLowerCase() === 'b') return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.from(data, 'base64'))
      const bytes: number[] = []
      for (let i = 0; i < data.length; i++) {
        if (data[i] === '_') bytes.push(32)
        else if (data[i] === '=' && /^[a-f0-9]{2}$/i.test(data.slice(i + 1, i + 3))) { bytes.push(parseInt(data.slice(i + 1, i + 3), 16)); i += 2 }
        else bytes.push(data.charCodeAt(i) & 255)
      }
      return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
    } catch { return '' }
  })
}
async function decodePartialText(part: ImapBodyPart, bytes: Uint8Array): Promise<string> {
  if (bytes.byteLength === 0) return ''
  const charset = part.params.CHARSET
  const header = `MIME-Version: 1.0\r\nContent-Type: ${part.type}/${part.subtype}${charset ? '; charset="' + charset.replace(/["\r\n\x00]/g, '') + '"' : ''}\r\nContent-Transfer-Encoding: ${part.encoding}\r\n\r\n`
  const prefix = new TextEncoder().encode(header)
  const raw = new Uint8Array(prefix.byteLength + bytes.byteLength)
  raw.set(prefix); raw.set(bytes, prefix.byteLength)
  const parser = new PostalMime({ maxNestingDepth: MAX_MIME_DEPTH, maxHeadersSize: MAX_HEADER_BYTES })
  const parsed = await parser.parse(raw)
  const value = part.subtype === 'html' ? parsed.html : parsed.text
  if (typeof value !== 'string') throw new Error('partial_text')
  if (!value && bytes.byteLength > 0) throw new Error('partial_text_empty')
  return value.slice(0, EXTERNAL_MAIL_LIMIT)
}
/** Assemble a reader message from selected IMAP text sections only. */
export async function assemblePartialMessage(input: {
  id: string; folderId: string; flags: { isRead: boolean; isFlagged: boolean }
  headers: Record<string, string>; internalDate?: string
  textParts: PartialTextPart[]; attachments?: ExternalAttachment[]; hasAttachments: boolean
}): Promise<ExternalMessage> {
  const headers = input.headers
  const from = decodeHeaderWords(headers.from || '')
  const angle = /<([^<>]+)>/.exec(from)
  const address = angle?.[1] || from.replace(/^"?|"?$/g, '').trim()
  const display = angle ? from.slice(0, from.indexOf('<')).replace(/["']/g, '').trim() : ''
  let bodyText = ''
  let bodyHtml = ''
  let charsetUnsupported = false
  for (const item of input.textParts) {
    const charset = item.part.params.CHARSET
    if (charset && !supportedCharset(charset)) { charsetUnsupported = true; continue }
    const decoded = await decodePartialText(item.part, item.bytes)
    if (item.part.subtype === 'html') bodyHtml = bodyHtml ? bodyHtml + '\n' + decoded : decoded
    else bodyText = bodyText ? bodyText + '\n\n' + decoded : decoded
  }
  if (charsetUnsupported) { bodyText = PARTIAL_BODY_PLACEHOLDER; bodyHtml = '' }
  const subject = decodeHeaderWords(headers.subject || '').slice(0, 2048)
  return {
    id: input.id, folderId: input.folderId,
    fromAddress: address.slice(0, 320), fromName: display.slice(0, 256) || undefined,
    toAddress: decodeHeaderWords(headers.to || '').slice(0, 2048), subject,
    receivedAt: normalizeMimeDate(input.internalDate) || normalizeMimeDate(headers.date),
    snippet: safeString(bodyText || subject, 4096).replace(/\s+/g, ' ').slice(0, 500),
    bodyText: bodyText || undefined, bodyHtml: bodyHtml || undefined,
    isRead: input.flags.isRead, isFlagged: input.flags.isFlagged,
    hasAttachments: input.hasAttachments, attachments: input.attachments,
  }
}
export function parseHeaderFields(raw: Uint8Array): Record<string, string> {
  if (!(raw instanceof Uint8Array) || raw.byteLength > MAX_HEADER_BYTES) throw new ExternalMailError('protocol', '邮件头超过安全上限。')
  const text = new TextDecoder('utf-8', { fatal: false }).decode(raw)
  const result: Record<string, string> = {}
  let current = ''
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current) { result[current] += ' ' + line.trim(); continue }
    const index = line.indexOf(':')
    if (index < 1) { current = ''; continue }
    const name = line.slice(0, index).trim().toLowerCase()
    if (!/^[a-z0-9-]{1,78}$/.test(name)) { current = ''; continue }
    current = name
    if (!(name in result)) result[name] = line.slice(index + 1).trim()
  }
  return result
}
