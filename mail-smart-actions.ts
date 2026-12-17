/**
 * Local-only reader conveniences, inspired by MailLite's OTP hub.
 * Independently adapted for Scripting; attribution/license: THIRD-PARTY-NOTICES.md.
 * A match is not sender authentication, link safety, or proof that a code is unexpired.
 * No IO, persistence, clipboard reads, model calls, or URL resolution in this module.
 */
import { stripMailNonBody, isMailHtmlDocument } from './mail/html-body'
import { plainMailParts, safeReaderLink } from './mail-reader-links'

export const SMART_TEXT_LIMIT = 64 * 1024
export const SMART_HTML_LIMIT = 128 * 1024
export const SENSITIVE_CLIPBOARD_TTL_MS = 60_000
export type SmartActionInput = { subject?: string; bodyText?: string; bodyHtml?: string; recipientHints?: string[] }
export type VerificationLink = { url: string; host: string }
export type MailSmartActions = { code: string; links: VerificationLink[]; limited: boolean; ambiguousCode: boolean }
type Anchor = { href: string; label: string }
const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '))
const BLOCK = /^(?:p|div|br|hr|tr|td|th|li|h[1-6]|section|article)$/
const MARKER = /验证码|校验码|动态码|确认码|安全码|认证码|验证代码|登录代码|登录码|激活码|一次性密码|(?:verification|security|confirmation|login|access|authentication|auth|one[ -]time|single[ -]use)\s+(?:code|passcode|pass(?:word))|\b(?:otp|passcode)\b|\byour\s+code\b/gi
const LINK_CONTEXT = /验证|确认(?:邮箱|邮件|账户|帐号|身份|本次登录)|激活|绑定|重置密码|登录|登入|verify|confirm\s+(?:your\s+)?(?:email|account|identity)|activat|magic\s*link|sign\s*in|log\s*in|reset\s+(?:your\s+)?pass(?:word)/i
const NON_AUTH_ACTION = /确认(?:订单|收货|地址|订阅)|confirm\s+(?:your\s+)?(?:order|delivery|address|subscription)/i
const BAD_LINK = /退订|取消订阅|隐私|条款|帮助|联系我们|unsubscribe|opt[-_]?out|preferences|privacy|terms|legal|support|helpcenter|view\s+in\s+browser/i

function bounded(value: unknown, limit: number): string { return typeof value === 'string' && value.length <= limit ? value : '' }
function normalize(text: string): string {
  return text.replace(/[０-９Ａ-Ｚａ-ｚ－]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\u00ad\u034f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/[\u00a0\u2007\u202f\u3000]/g, ' ').replace(/\r\n?/g, '\n')
}
function entities(value: string): string {
  return value.replace(/&#(x[0-9a-f]+|[0-9]+);?/gi, (_, digits: string) => {
    const point = digits[0].toLowerCase() === 'x' ? parseInt(digits.slice(1), 16) : parseInt(digits, 10)
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : ''
  }).replace(/&(?:nbsp|ensp|emsp|thinsp);/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&apos;|&#39;/gi, "'").replace(/&amp;/gi, '&')
}
function attributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null)
  const pattern = /([a-z][a-z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(raw))) {
    const name = match[1].toLowerCase()
    // Match the display sanitizer's first attribute, but ambiguous href fails closed.
    if (Object.prototype.hasOwnProperty.call(attrs, name)) { if (name === 'href') attrs[name] = '' }
    else attrs[name] = entities(match[2] ?? match[3] ?? match[4] ?? '')
  }
  return attrs
}
function hidden(raw: string, attrs: Record<string, string>): boolean {
  const style = (attrs.style || '').replace(/\/\*[\s\S]*?\*\//g, '')
  return /(?:^|\s)hidden(?:\s|=|\/|$)/i.test(raw.replace(/"[^"]*"|'[^']*'/g, '')) || /^true$/i.test(attrs['aria-hidden'] || '') ||
    /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|mso-hide\s*:\s*all|opacity\s*:\s*0(?:\.0*)?|(?:font-size|max-height)\s*:\s*0(?:px|pt|em|rem)?)\s*(?:!important\s*)?(?:;|$)/i.test(style)
}
/** Read visible current-message text and anchors, never render or execute sender HTML. */
function inspectHtml(html: string): { text: string; anchors: Anchor[]; limited: boolean; sawText: boolean; suppressed: boolean } {
  const stripped = stripMailNonBody(html)
  let sawText = false, suppressed = stripped !== html
  const tokens = stripped.match(/<(?:"[^"]*"|'[^']*'|[^'">])*>|[^<]+|</g) || []
  if (tokens.length > 16_000) return { text: '', anchors: [], limited: true, sawText: true, suppressed: true }
  const stack: { tag: string; skip: boolean; anchor?: Anchor }[] = []
  const output: string[] = []; const anchors: Anchor[] = []
  for (const token of tokens) {
    if (!token.startsWith('<')) {
      const text = entities(token)
      if (text.trim()) sawText = true
      if (!stack[stack.length - 1]?.skip) {
        output.push(text)
        for (let i = stack.length - 1; i >= 0; i--) { if (stack[i].anchor) { stack[i].anchor!.label += text; break } }
      }
      continue
    }
    const tag = /^<\s*(\/?)\s*([a-z][a-z0-9]*)\b([\s\S]*?)>$/i.exec(token)
    if (!tag) continue
    const name = tag[2].toLowerCase()
    if (tag[1]) {
      const at = stack.map(frame => frame.tag).lastIndexOf(name)
      if (at >= 0) stack.splice(at)
      if (BLOCK.test(name)) output.push('\n')
      continue
    }
    const attrs = attributes(tag[3])
    const skip = Boolean(stack[stack.length - 1]?.skip) || hidden(tag[3], attrs) ||
      /^(?:blockquote|footer|script|style|head|title|template|noscript|svg|math|iframe|object)$/i.test(name) ||
      /(?:^|\s)(?:gmail_quote|yahoo_quoted|protonmail_quote|gmail_signature|moz-signature)(?:\s|$)/i.test(attrs.class || '')
    if (skip) suppressed = true
    if (BLOCK.test(name)) output.push('\n')
    let anchor: Anchor | undefined
    if (!skip && name === 'a' && attrs.href && anchors.length < 128) { anchor = { href: attrs.href, label: '' }; anchors.push(anchor) }
    // In HTML a slash does not close a non-void element (e.g. <div hidden/>).
    if (!VOID.has(name)) stack.push({ tag: name, skip, anchor })
    if (stack.length > 128) return { text: '', anchors: [], limited: true, sawText: true, suppressed: true }
  }
  return { text: normalize(output.join('')), anchors, limited: false, sawText, suppressed }
}
function currentText(text: string): string {
  const value = normalize(text)
  const history = value.search(/^\s*(?:-{3,}\s*(?:Original Message|Forwarded message|原始邮件|转发(?:的)?邮件)|Begin forwarded message\s*:|转发的邮件\s*[:：]|On\s+[^\n]{1,500}\s+wrote\s*:|在[^\n]{1,200}(?:写道|寫道)\s*[:：])/im)
  const fresh = history < 0 ? value : value.slice(0, history)
  return plainMailParts(fresh).main.split('\n').filter(line => !/^\s*>/.test(line)).join('\n')
}
function redactNonCodes(text: string): string {
  const blank = (value: string) => value.replace(/[^\n]/g, ' ')
  return text.replace(/https?:\/\/[^\s<>]+|[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi, blank)
    .replace(/\b(?:19|20)\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\b\d{1,2}:\d{2}(?::\d{2})?\b/g, blank)
    .replace(/\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/g, blank)
    .replace(/(?:©|copyright)[^\n]{0,240}/gi, blank)
}
function codeCandidates(source: string, excluded: Set<string>): string[] {
  const text = redactNonCodes(source)
  const hasMarker = new RegExp(MARKER.source, 'i').test(text)
  if (!hasMarker && !/\bGoogle\b/i.test(text)) return []
  const found = new Set<string>()
  if (hasMarker || /\bGoogle\b/i.test(text)) {
    for (const match of text.matchAll(/\bG-(\d{6})\b/gi)) if (!excluded.has(match[1])) found.add(match[1])
  }
  const pattern = /(^|[^a-z0-9_-])((?:\d[ \t]+){3,7}\d|\d{3,4}[ \t]+\d{3,4}|[a-z0-9]{2,4}-[a-z0-9]{2,4}|[a-z0-9]{4,8})(?![a-z0-9_-])/gi
  let match: RegExpExecArray | null; let count = 0
  while ((match = pattern.exec(text))) {
    const token = match[2]; const grouped = token.replace(/[ \t]+/g, '')
    const compact = grouped.replace(/-/g, '')
    const code = /^\d+$/.test(compact) ? compact : grouped
    if (!/^\d{4,8}$/.test(compact) && !(/^[a-z0-9]{5,8}$/i.test(compact) && /[a-z]/i.test(compact) && /\d/.test(compact))) continue
    if (++count > 1000) break
    if (excluded.has(compact.toUpperCase()) || /^(?:19|20)\d{2}$/.test(compact)) continue
    const start = match.index + match[1].length; const end = start + token.length
    const left = text.slice(Math.max(0, start - 100), start); const right = text.slice(end, end + 100)
    if (/\d[ \t]+$/.test(left) || /^[ \t]+\d/.test(right)) continue
    if (/(?:手机(?:号|号码)?|尾号|账号|帐号|订单号?|流水号?|交易号?|金额|编号|postal\s*code|zip\s*code|order\s*(?:id|number))\s*[:：=]?\s*$/i.test(left) || /^\s*[,，:：!！]?\s*(?:您好|你好|先生|女士|用户|会员)/.test(right) || /^\s*(?:分钟|秒|小时|天|年|元|px\b|pt\b|minutes?\b|hours?\b|seconds?\b)/i.test(right)) continue
    // Candidate-local context avoids dropping every marker after the first 100.
    const nearby = [...left.matchAll(new RegExp(MARKER.source, 'gi'))]
    const direct = nearby.some(marker => {
      const gap = left.slice((marker.index ?? 0) + marker[0].length)
      return gap.length <= 28 && /^[\s为是:：;；="'【\[（(]*(?:(?:is\b|you\s+need(?:\s+to\s+(?:log\s*in|login|sign\s*in))?)[\s:：="'\[]*)?$/i.test(gap)
    })
    const following = /^\s*(?:is\s+your\b[^.!\n]{0,40}\b(?:code|otp|passcode)|(?:是您的|是你的|为您的)[^。！\n]{0,20}(?:验证码|安全码|代码))/i.test(right)
    const line = text.slice(text.lastIndexOf('\n', start - 1) + 1, text.indexOf('\n', end) < 0 ? text.length : text.indexOf('\n', end)).trim()
    const standalone = line === token.trim() && nearby.some(marker => left.length - ((marker.index ?? 0) + marker[0].length) <= 64)
    if (direct || following || standalone) found.add(code)
  }
  return [...found]
}
/** HTTPS only, no credentials/local targets/control obfuscation. Does not authenticate the host. */
export function safeVerificationUrl(raw: string): string {
  const value = safeReaderLink(raw)
  if (!value || !/^https:\/\//i.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i.test(value)) return ''
  try {
    const url = new URL(value)
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname) || /^[\d.]+$/.test(url.hostname) || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/i.test(url.hostname) || url.port) return ''
    url.hostname = url.hostname.toLowerCase()
    return url.href
  } catch { return '' }
}
function verificationLink(raw: string, label: string, context: string): VerificationLink | null {
  const value = safeVerificationUrl(raw)
  if (!value) return null
  try {
    const url = new URL(value)
    let decoded = value
    try { decoded = decodeURIComponent(value) } catch { return null }
    if (NON_AUTH_ACTION.test(label) || NON_AUTH_ACTION.test(context) || BAD_LINK.test(label) || BAD_LINK.test(decoded) || /\.(?:png|jpe?g|gif|svg|webp|ico|css|js|woff2?|pdf)(?:[?#]|$)/i.test(decoded)) return null
    const path = decodeURIComponent(url.pathname)
    const purpose = /verif|confirm|activat|validat|magic|bind|reset[-_/]?(?:pass(?:word))?|auth(?:orize)?|login|signin|session|sso/i.test(path)
    const credential = /(?:^|[?&#])(?:(?:token|ticket|key|auth_token|linkid)=[^&#]+|code=[^&#]{6,})/i.test(decoded)
    if (!(LINK_CONTEXT.test(label) && (purpose || credential)) && !(LINK_CONTEXT.test(context) && purpose)) return null
    return { url: value, host: url.hostname }
  } catch { return null }
}
export function extractMailSmartActions(input: SmartActionInput): MailSmartActions {
  const subject = normalize(bounded(input.subject, 2048))
  const rawHtml = typeof input.bodyHtml === 'string' ? input.bodyHtml : ''
  const rawText = typeof input.bodyText === 'string' ? input.bodyText : ''
  let html = inspectHtml(bounded(rawHtml, SMART_HTML_LIMIT))
  // Only an actually empty shell may fall back; hidden/excluded text must not be resurrected.
  let usedText = false, source = html.text
  if (!rawHtml.trim() || (!html.sawText && !html.suppressed && !html.limited && rawHtml.length <= SMART_HTML_LIMIT)) {
    usedText = true
    const plain = bounded(rawText, SMART_TEXT_LIMIT)
    if (isMailHtmlDocument(plain)) { html = inspectHtml(plain); source = html.text }
    else source = plain
  }
  const text = currentText(source)
  const excluded = new Set<string>()
  for (const hint of [...(input.recipientHints || []).slice(0, 20), subject, text]) {
    for (const match of hint.matchAll(/([a-z0-9._%+\-]+)@[a-z0-9.\-]+\.[a-z]{2,}/gi)) {
      excluded.add(match[1].split('+')[0].replace(/-/g, '').toUpperCase())
    }
  }
  const freshSubject = /^\s*(?:re|fw|fwd|回复|转发)\s*[:：]/i.test(subject) ? '' : subject
  const codes = [...new Set([...codeCandidates(freshSubject, excluded), ...codeCandidates(text, excluded)])]
  const links: VerificationLink[] = []
  const add = (link: VerificationLink | null) => { if (link && links.length < 3 && !links.some(item => item.url === link.url)) links.push(link) }
  for (const anchor of html.anchors) add(verificationLink(anchor.href, normalize(anchor.label), freshSubject))
  let urlCount = 0
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'\u0000-\u001f]+/gi)) {
    if (++urlCount > 128) break
    const raw = match[0].replace(/[.,;!，。；！)\]}>]+$/g, '')
    add(verificationLink(raw, '', freshSubject + '\n' + text.slice(Math.max(0, (match.index ?? 0) - 100), match.index)))
  }
  return { code: codes.length === 1 ? codes[0] : '', links, ambiguousCode: codes.length > 1, limited: html.limited || (!usedText && rawHtml.length > SMART_HTML_LIMIT) || (usedText && rawText.length > SMART_TEXT_LIMIT) }
}

export type VerificationOpenPort = { confirm: (url: string) => Promise<boolean>; open: (url: string) => Promise<boolean> }
/** User confirmation is required, and an exited/replaced account cannot launch a stale link. */
export async function openMailVerificationLink(value: string, port: VerificationOpenPort, current: () => boolean): Promise<'opened' | 'cancelled' | 'stale' | 'failed'> {
  if (!current()) return 'stale'
  const url = safeVerificationUrl(value)
  if (!url) return 'failed'
  try {
    if (!await port.confirm(url)) return 'cancelled'
    if (!current()) return 'stale'
    const opened = await port.open(url)
    return current() ? opened ? 'opened' : 'failed' : 'stale'
  } catch { return 'failed' }
}

export type SensitiveCopyPort = { write: (value: string, options: { localOnly: true; expirationDate: Date }) => Promise<void>; now?: () => number }
/** No weak fallback, no clipboard reads/clear timer (which could erase newer user data). */
export async function copyMailSmartAction(value: string, kind: 'code' | 'link', port: SensitiveCopyPort, current: () => boolean): Promise<'copied' | 'stale' | 'failed'> {
  if (!current()) return 'stale'
  const compact = value.replace(/-/g, '')
  if (kind === 'link' ? !safeVerificationUrl(value) : !/^(?:[a-z0-9]{4,8}|[a-z0-9]{2,4}-[a-z0-9]{2,4})$/i.test(value) || compact.length > 8 || !/\d/.test(compact)) return 'failed'
  try {
    await port.write(value, { localOnly: true, expirationDate: new Date((port.now || Date.now)() + SENSITIVE_CLIPBOARD_TTL_MS) })
    return current() ? 'copied' : 'stale'
  } catch { return 'failed' }
}
