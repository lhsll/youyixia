import { ExternalFolder, ExternalMessage, externalMessageSummary } from './external-types'
import { extractMailSmartActions } from './mail-smart-actions'

/** Best-effort foreground inspection, not a spam rescue/move operation. */
export const JUNK_SCAN_INTERVAL_MS = 2 * 60 * 1000
export const JUNK_HEADER_LIMIT = 30
export const JUNK_BODY_LIMIT = 5
/** Each dedicated provider read must enforce this before downloading its body. */
export const JUNK_TEXT_BYTE_LIMIT = 128 * 1024
export const JUNK_CODE_WINDOW_MS = 30 * 60 * 1000
export const JUNK_CODE_NOTICE = '垃圾邮件中的验证码候选 · 发件人未经认证，邮件未移动'

/** Prefer the server's special-use flag. An ambiguous folder name fails closed. */
export function junkFolder(folders: ExternalFolder[]): ExternalFolder | undefined {
  const declared = folders.filter(folder => folder.specialUse === 'junk')
  if (declared.length) return declared.length === 1 ? declared[0] : undefined
  const named = folders.filter(folder => {
    const leaf = folder.name.trim().split(/[/.]/).pop()?.trim() || ''
    return /^(?:junk(?:\s*e-?mail)?|spam|垃圾(?:邮件|郵件)|广告邮件|廣告郵件)$/i.test(leaf)
  })
  return named.length === 1 ? named[0] : undefined
}
export function recentJunkHeader(mail: ExternalMessage, now: number): boolean {
  const received = Date.parse(mail.receivedAt || '')
  // Missing dates and future-dated messages cannot indefinitely keep a code alive.
  return Number.isFinite(received) && received <= now + 60_000 && now - received <= JUNK_CODE_WINDOW_MS
}
export function mayContainJunkCode(mail: ExternalMessage): boolean {
  return /验证码|校验码|动态码|安全码|认证码|确认码|登录|登入|一次性密码|验证代码|验证您的|(?:verif(?:y|ication)|security|authentication|confirmation|one[ -]time|single[ -]use|login|log\s*in|sign\s*in|\botp\b|\bpasscode\b|your\s+code)/i.test((mail.subject || '').slice(0, 2048) + '\n' + (mail.snippet || '').slice(0, 4096))
}
/** Reuse the reader's conservative local extractor. Never add a raw code field. */
export function junkCodeSummary(mail: ExternalMessage, address: string, now: number): ExternalMessage | undefined {
  if (!recentJunkHeader(mail, now)) return undefined
  const match = extractMailSmartActions({ subject: mail.subject, bodyText: mail.bodyText, bodyHtml: mail.bodyHtml, recipientHints: [address, mail.toAddress || ''] })
  if (!match.code || match.ambiguousCode || match.limited) return undefined
  return { ...externalMessageSummary(mail), snippet: JUNK_CODE_NOTICE }
}
