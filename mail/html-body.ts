/** Shared display preprocessing. Sender declarations and non-body blocks are never reader text. */
export function stripMailNonBody(value: unknown): string {
  const source = typeof value === 'string' ? value : ''
  return source
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<!doctype\b(?:"[^"]*"|'[^']*'|\[[\s\S]*?\]|[^'">])*(?:>|$)/gi, '')
    .replace(/<\?[\s\S]*?(?:\?>|$)/g, '')
    .replace(/<!\s*\[\s*(?:if\b[^\]]*|endif)\s*\]\s*>/gi, '')
    .replace(/<\s*(script|style|noscript|template|iframe|object|svg|math|head|title)\b[^>]*>[\s\S]*?(?:<\s*\/\s*\1\s*>|$)/gi, '')
}

/** Do not interpret ordinary text/plain (including code examples) as HTML. */
export function isMailHtmlDocument(value: string): boolean {
  return /^\s*(?:\uFEFF\s*)?(?:<!doctype\b|<html\b|<head\b|<\?xml\b)/i.test(value)
}
