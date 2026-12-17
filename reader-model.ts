// Pure reader helpers. Drafts stay in memory; opening one never sends a message.
export type ReaderMessage = { subject?: string; fromName?: string; fromAddress: string; toAddress?: string; receivedAt?: string; isRead?: boolean; isFlagged?: boolean; bodyText?: string; bodyHtml?: string }
export type ReaderDraft = { to: string; subject: string; body: string }
export function readerDate(value?: string, compact = false): string {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return date.toLocaleString('zh-CN', compact ? { hour: '2-digit', minute: '2-digit', hour12: false } : { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}
export function readerDraft(kind: 'reply' | 'forward', mail: ReaderMessage, plainText: string): ReaderDraft {
  const subject = (mail.subject || '（无主题）').replace(/[\r\n]+/g, ' ').slice(0, 1000)
  const prefix = kind === 'reply' ? 'Re' : 'Fwd'
  const prefixed = (kind === 'reply' ? /^(?:re|回复)\s*[:：]/i : /^(?:fw|fwd|转发)\s*[:：]/i).test(subject) ? subject : `${prefix}: ${subject}`
  const address = mail.fromAddress.trim()
  const to = kind === 'reply' && /^[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+$/.test(address) ? address : ''
  const quoted = plainText.slice(0, 100_000)
  const sender = [mail.fromName?.replace(/[\r\n]+/g, ' '), address.replace(/[\r\n]+/g, ' ')].filter(Boolean).join(' · ')
  const header = `发件人：${sender}\n日期：${readerDate(mail.receivedAt) || '未提供'}\n主题：${subject}`
  // No To/Cc/Bcc carry-over, no HTML, no implicit attachment, no thread headers.
  return { to, subject: prefixed, body: `\n\n${kind === 'forward' ? '---------- 转发邮件 ----------' : '---------- 原邮件 ----------'}\n${header}\n\n${quoted}` }
}
