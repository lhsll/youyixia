/** A detector is a convenience, not permission to navigate or send. */
export function safeReaderLink(raw: string): string {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\u0000-\u0020\u007f\\<>"\u202a-\u202e\u2066-\u2069]/.test(raw)) return ''
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.hostname && !url.username && !url.password ? url.href : ''
    if (url.protocol === 'mailto:') return /^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,63}$/i.test(raw.slice(7)) ? raw : ''
    if (url.protocol === 'tel:') return /^\+?[0-9().-]{3,32}$/.test(raw.slice(4)) ? raw : ''
  } catch {}
  return ''
}
export async function openReaderLink(raw: string, preview = false): Promise<void> {
  const url = safeReaderLink(raw)
  if (!url) { await Dialog.alert({ title: '此链接暂不支持', message: '为安全起见，未交给其他应用。你仍可选中正文复制；日期、地址和运单操作请在相应应用中核对。' }); return }
  if (preview) { await Dialog.alert({ title: '离线链接示例', message: '这是合成预览，不会打开浏览器、拨号或发送邮件。' }); return }
  if (!await Dialog.confirm({ title: '打开邮件中的链接？', message: `${url}\n\n请核对实际地址。继续将交给系统，网站或目标应用可能获知访问记录；此处不会自动发送邮件或拨打电话。`, confirmLabel: '交给系统', cancelLabel: '取消' })) return
  const ok = await Safari.openURL(url)
  if (!ok) await Dialog.alert({ title: '未能打开', message: '系统未能处理这个链接。你仍可选中正文复制地址。' })
}
export type MailTextSpan = { text: string; url?: string }
/** Bounded, conservative URL/email/phone recognition; not claimed as NSDataDetector. */
export function mailTextSpans(text: string): MailTextSpan[] {
  const spans: MailTextSpan[] = []
  const pattern = /https?:\/\/[^\s<>"\u0000-\u001f]+|[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,63}|(?:\+\d[\d .()-]{6,24}\d)/gi
  let last = 0, count = 0, match: RegExpExecArray | null
  while ((match = pattern.exec(text)) && count < 160) {
    let label = match[0].replace(/[.,;:!?，。；：！？)\]}>]+$/g, '')
    const candidate = /^https?:/i.test(label) ? label : label.includes('@') ? 'mailto:' + label : 'tel:' + label.replace(/[ ().-]/g, '')
    const url = safeReaderLink(candidate)
    if (!url) continue
    if (match.index > last) spans.push({ text: text.slice(last, match.index) })
    spans.push({ text: label, url }); last = match.index + label.length; count++
  }
  if (last < text.length) spans.push({ text: text.slice(last) })
  return spans.length ? spans : [{ text }]
}
export type PlainMailParts = { main: string; quote: string; signature: string }
export function plainMailParts(text: string): PlainMailParts {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let quoteAt = -1
  for (let i = 1; i < lines.length; i++) {
    if (/^\s*(?:On\s+.{1,500}\s+wrote\s*:|在\s*.{1,200}(?:写道|寫道)\s*[:：]|-{3,}\s*(?:Original Message|原始邮件|转发邮件)\s*-{3,})\s*$/i.test(lines[i]) || (/^\s*>/.test(lines[i]) && /^\s*>/.test(lines[i + 1] || ''))) { quoteAt = i; break }
  }
  const mainLines = quoteAt >= 0 ? lines.slice(0, quoteAt) : lines
  let signatureAt = -1
  for (let i = 1; i < mainLines.length; i++) {
    if (/^\s*--\s?$/.test(mainLines[i]) && (mainLines.length - i >= 5 || mainLines.slice(i + 1).join('\n').length >= 160)) { signatureAt = i; break }
  }
  return { main: (signatureAt >= 0 ? mainLines.slice(0, signatureAt) : mainLines).join('\n'), signature: signatureAt >= 0 ? mainLines.slice(signatureAt).join('\n') : '', quote: quoteAt >= 0 ? lines.slice(quoteAt).join('\n') : '' }
}
