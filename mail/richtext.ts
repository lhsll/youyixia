/**
 * 正文归一化：所有 provider 共用，不随厂商分叉。
 * ui.tsx 从这里导入并 re-export；富文本失败回退仍需保留段落、解码实体并丢弃非正文块。
 */
import { stripMailNonBody, isMailHtmlDocument } from './html-body'
export interface BodyParts { bodyText?: string; bodyHtml?: string }

export function htmlToText(html: string): string {
  return stripMailNonBody(html)
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/blockquote|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<\/(td|th)\s*>/gi, '\t')
    .replace(/<[^>]*>/g, '')
    .replace(/&#(x[0-9a-f]+|[0-9]+);?/gi, (_, digits: string) => {
      const point = digits[0].toLowerCase() === 'x' ? parseInt(digits.slice(1), 16) : parseInt(digits, 10)
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : ''
    })
    .replace(/&(?:nbsp|ensp|emsp|thinsp);/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[\t ]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** A provider occasionally puts an entire HTML document in the text field. */
export function normalizeReaderPlainText(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  return isMailHtmlDocument(text) ? htmlToText(text) : text
}

/** 泛型入参：允许直接传 Mail / CanonicalMessage 等更宽的对象，不影响既有调用形态。 */
export function plainBody<T extends BodyParts>(mail: T): string {
  if (mail && typeof mail.bodyText === 'string' && mail.bodyText.trim()) return normalizeReaderPlainText(mail.bodyText)
  return htmlToText(mail && typeof mail.bodyHtml === 'string' ? mail.bodyHtml : '')
}

export function richAvailable(mail: BodyParts | null | undefined): boolean {
  return Boolean(mail && typeof mail.bodyHtml === 'string' && mail.bodyHtml.trim())
}