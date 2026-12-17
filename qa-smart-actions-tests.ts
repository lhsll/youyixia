import { Script } from 'scripting'
import { extractMailSmartActions as extract, safeVerificationUrl, copyMailSmartAction, openMailVerificationLink, SMART_HTML_LIMIT, SMART_TEXT_LIMIT, SENSITIVE_CLIPBOARD_TTL_MS } from './mail-smart-actions'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error('FAIL: ' + label); assertions++ }
const link = 'https://auth.example.com/verify?ticket=synthetic&uid=9'
async function main() {
  const positive: [string, string][] = [
    ['您的验证码是：731924，请在 5 分钟内使用。', '731924'],
    ['验证码为；：ERXMX2，5分钟内有效。', 'ERXMX2'],
    ['Your verification code is: 482951', '482951'],
    ['Your one-time passcode: 7391', '7391'],
    ['Your login code is AB12CD', 'AB12CD'],
    ['Here is the Steam Guard login code you need to login: 8K4M9', '8K4M9'],
    ['您的激活码是：731924', '731924'],
    ['验证码：123-456', '123456'],
    ['验证码：1234-5678', '12345678'],
    ['验证码：1234 5678', '12345678'],
    ['验证码：ＡＢ１２－ＣＤ３４', 'AB12-CD34'],
    ['验证码：１２３－４５６', '123456'],
    ['Your code is 004812', '004812'],
    ['481920 is your GitHub authentication code', '481920'],
    ['731924是您的登录验证码。', '731924'],
    ['验证码：2 7 1 0 9 9', '271099'],
    ['验证码：123 456', '123456'],
    ['验证码：123\t456', '123456'],
    ['验证码：１２３４５６', '123456'],
    ['验证码：12\u200b3456', '123456'],
    ['验证码：\n\nAB12-CD34\n\n请保密', 'AB12-CD34'],
    ['Google 验证码 G-739104', '739104'],
    ['您的验证码是：\n\n639105\n\n请勿分享', '639105'],
  ]
  for (const [bodyText, expected] of positive) check(extract({ bodyText }).code === expected, 'positive template ' + assertions)
  check(extract({ subject: '验证码 731924', bodyText: '您好' }).code === '731924', 'subject-only code')
  const negative = [
    '订单 483211，金额 128.00 元，交易号 84920192。',
    '验证码说明：2026-12-05，1997-2026。',
    '验证码说明，验证码不在邮件中。© 2026 Company CA 94043',
    '验证码：1234567890',
    '验证码：1 2 3 4 5 6 7 8 9',
    '验证码：123456，您好：',
    '验证码：2026',
    '验证码：123456分钟',
    '验证码请查阅账号：123456',
    '验证码请到 https://example.com/731924 查看',
    '验证码请联系 731924@example.com',
    'Verification code postal code: 94043',
    'Your verification code is absent. Order number: 731924',
    '> Your verification code is: 731924',
    '----- Original Message -----\n验证码：731924',
    'On Monday the sender wrote:\n验证码：731924',
    '在星期一，发件人写道：\n验证码：731924',
  ]
  for (const bodyText of negative) check(!extract({ bodyText }).code, 'negative template ' + assertions)
  check(!extract({ subject: 'Re: 验证码 731924' }).code, 'reply subject is not a fresh code')
  check(extract({ bodyText: '新的验证码：482951\n\nOn Monday someone wrote:\n> 验证码：731924' }).code === '482951', 'history does not compete with current code')
  for (const boundary of ['---------- Forwarded message ---------', 'Begin forwarded message:', '----- 转发的邮件 -----', '转发的邮件：', '----- 转发邮件 -----']) {
    check(!extract({ bodyText: boundary + '\n验证码：731924' }).code, 'forwarded-only code excluded: ' + boundary)
    check(!extract({ subject: '请确认邮箱', bodyText: boundary + '\n请确认邮箱：' + link }).links.length, 'forwarded-only link excluded: ' + boundary)
    check(extract({ bodyText: '新的验证码：482951\n\n' + boundary + '\n验证码：731924' }).code === '482951', 'fresh code survives forwarded history: ' + boundary)
    const freshLink = extract({ subject: '请确认邮箱', bodyText: '请确认邮箱：' + link + '\n\n' + boundary + '\n请确认邮箱：https://old.example.com/verify?ticket=old' })
    check(freshLink.links.length === 1 && freshLink.links[0].url === link, 'fresh link survives forwarded history: ' + boundary)
  }
  const ambiguous = extract({ bodyText: '验证码：731924\n验证码：482951' })
  check(!ambiguous.code && ambiguous.ambiguousCode, 'different explicit codes are not silently ranked')
  check(extract({ subject: '验证码 731924', bodyText: '验证码：731924' }).code === '731924', 'same code deduplicates')
  check(!extract({ bodyText: '验证码：731924', recipientHints: ['731924' + '@example.com'] }).code, 'recipient local part is excluded')
  const html = `<html><head><style>.noise{color:#731924}</style><title>验证码 482951</title></head><body><div hidden><p>验证码：482951</p></div><div style="display:none"><span>验证码：482951</span></div><div class="gmail_quote">验证码：482951</div><p>您的<span>验证码</span>是：</p><table><tr><td>639105</td></tr></table><blockquote>验证码：482951</blockquote></body></html>`
  check(extract({ bodyHtml: html }).code === '639105', 'visible HTML excludes hidden head CSS and history')
  check(extract({ bodyHtml: '<p>Your <b>verification code</b> is: <strong>482951</strong></p>' }).code === '482951', 'inline spacing survives entity decoding')
  check(extract({ bodyHtml: '<p>验证码：&#55;&#51;&#49;&#57;&#50;&#52;</p>' }).code === '731924', 'numeric entities decode')
  for (const attr of ['hidden', 'aria-hidden="true"', 'style="opacity:0"', 'style="font-size:0px"', 'style="visibility:hidden"', 'style="mso-hide:all"']) check(!extract({ bodyHtml: `<div ${attr}><span>验证码：731924</span></div>` }).code, 'hidden HTML exclusion ' + attr)
  check(!extract({ bodyHtml: '<div hidden/><p>验证码：731924</p>' }).code, 'non-void self-closing slash cannot escape hidden container')
  check(!extract({ bodyText: '验证码：482951', bodyHtml: '<div hidden>验证码：482951</div>' }).code, 'alternative text cannot reintroduce hidden HTML code')
  check(!extract({ bodyText: 'x'.repeat(SMART_TEXT_LIMIT) + '验证码：731924' }).code, 'oversized text skipped whole')
  check(extract({ bodyText: 'x'.repeat(SMART_TEXT_LIMIT + 1) }).limited, 'oversized text reports limit')
  check(extract({ bodyHtml: '<p>'.repeat(129) + '验证码：731924' }).limited, 'HTML depth budget')
  check(extract({ bodyHtml: '<p>x</p>'.repeat(6000) }).limited, 'HTML token budget')
  check(extract({ bodyHtml: 'x'.repeat(SMART_HTML_LIMIT + 1) }).limited, 'HTML byte-independent character budget')
  check(!extract({ bodyHtml: 'x'.repeat(SMART_HTML_LIMIT) + '验证码：731924' }).code, 'oversized HTML not clipped into candidate')
  const htmlLink = extract({ subject: 'Verify your email address', bodyHtml: `<div hidden><a href="https://hidden.example.com/verify">Verify Email</a></div><a href="https://auth.example.com/verify?ticket=synthetic&amp;uid=9"><span>Verify Email</span></a><a href="https://example.com/unsubscribe">Unsubscribe</a><blockquote><a href="https://old.example.com/verify">Verify Email</a></blockquote>` })
  check(htmlLink.links.length === 1 && htmlLink.links[0].url === link && htmlLink.links[0].host === 'auth.example.com', 'visible verification anchor and ampersand decode')
  check(extract({ subject: '请确认邮箱', bodyText: '请点击链接激活：' + link + '。' }).links[0]?.url === link, 'plain confirmation link')
  check(extract({ bodyHtml: `<a href="${link}" title="a > b">确认邮箱</a>` }).links[0]?.url === link, 'quoted tag delimiter does not truncate attributes')
  check(extract({ bodyHtml: `<a href="${link}">确认邮箱</a><a href="${link}">Verify Email</a>` }).links.length === 1, 'duplicate links deduplicate')
  check(extract({ subject: '确认邮箱', bodyHtml: Array.from({ length: 8 }, (_, i) => `<a href="https://auth${i}.example.com/verify?ticket=fixture">确认</a>`).join('') }).links.length === 3, 'at most three links')
  for (const raw of ['javascript:alert(1)', 'data:text/html,test', 'http://example.com/verify', 'https://user@example.com/verify', 'https://localhost/verify', 'https://127.0.0.1/verify', 'https://2130706433/verify', 'https://[::1]/verify', 'https://service.local/verify', 'https://example.com:444/verify', 'https://example.com/verify%0aheader', 'https://example.com/verify\\evil', 'https://example.com/\u202everify']) check(!safeVerificationUrl(raw), 'unsafe verification target')
  for (const path of ['/privacy?token=x', '/unsubscribe?token=x', '/%75nsubscribe?token=x', '/preferences', '/verify.png', '/helpcenter/verify']) check(!extract({ subject: '确认邮箱', bodyHtml: `<a href="https://example.com${path}">确认邮箱</a>` }).links.length, 'non-action URL excluded')
  check(!extract({ bodyHtml: `<a href="${link}" href="https://evil.example.com/verify">确认邮箱</a>` }).links.length, 'duplicate href fails closed')
  check(!extract({ subject: '云服务到期', bodyText: '登录续费：https://portal.example.com' }).links.length, 'homepage is not a magic link')
  check(!extract({ bodyHtml: '<a href="https://example.com/verify">隐私条款</a>' }).links.length, 'negative label overrides path')
  check(!extract({ bodyHtml: `<script><a href="${link}">确认</a></script>` }).links.length, 'script cannot supply action')
  check(!extract({ bodyHtml: '<div style="display:none" style="color:red"><p>验证码：731924</p></div>' }).code, 'duplicate style cannot expose renderer-hidden code')
  check(extract({ bodyHtml: '<div style="color:red" style="display:none"><p>验证码：731924</p></div>' }).code === '731924', 'first style matches display sanitizer')
  check(extract({ bodyHtml: '<div aria-hidden="false">验证码：731924</div>' }).code === '731924', 'aria-hidden false is not a boolean hidden attribute')
  check(extract({ bodyHtml: '<div data-hidden="false">验证码：731924</div>' }).code === '731924', 'data-hidden is not hidden')
  check(extract({ bodyHtml: '<div class=hidden>验证码：731924</div>' }).code === '731924', 'class named hidden does not become hidden attribute')
  check(extract({ bodyHtml: '<html><body>  <div></div></body></html>', bodyText: '验证码：731924' }).code === '731924', 'empty HTML shell may use actual text part')
  check(extract({ bodyText: '<html><body><div hidden>验证码：482951</div><p>验证码：731924</p></body></html>' }).code === '731924', 'HTML document in text field still excludes hidden decoy')
  check(extract({ bodyText: '<html><body><a href="https://auth.example.com/verify?ticket=fixture">确认邮箱</a></body></html>' }).links.length === 1, 'HTML text part retains explicit verification anchors')
  check(extract({ bodyText: '您的验证码是：\n'.repeat(150) + '482951' }).code === '482951', 'candidate-local matching after 100 markers')
  check(extract({ bodyText: 'verification information '.repeat(2000) + '\nYour code is 731924' }).code === '731924', 'ordinary words do not consume numeric candidate budget')
  check(extract({ bodyHtml: '<a href="https://auth.example.com/login?token=fixture">登录</a>' }).links.length === 1, 'Chinese login link with credential')
  for (const [path, label] of [['/order?code=200', '确认订单'], ['/order/confirm?id=fixture', '确认收货'], ['/address/confirm', '确认地址'], ['/confirm?code=1', '确认订阅']]) check(!extract({ bodyHtml: `<a href="https://shop.example.com${path}">${label}</a>` }).links.length, 'non-auth confirmation action excluded')
  check(extract({ bodyHtml: `<a href="https://AUTH.example.com/verify?ticket=synthetic&amp;uid=9">确认邮箱</a><a href="${link}">确认邮箱</a>` }).links.length === 1, 'host case canonicalization and duplicate budget')
  check(!extract({ bodyHtml: '<a href="https://auth.example.com/verify?ticket=x&amp;extra=100%">确认邮箱</a>' }).links.length, 'malformed percent-encoding deliberately fails closed')
  const copyWrites: { value: string; localOnly: boolean; expiry: number }[] = []
  const port = { now: () => 1000, write: async (value: string, options: { localOnly: true; expirationDate: Date }) => { copyWrites.push({ value, localOnly: options.localOnly, expiry: options.expirationDate.getTime() }) } }
  check(await copyMailSmartAction('004812', 'code', port, () => true) === 'copied', 'explicit copy succeeds')
  check(copyWrites[0].value === '004812' && copyWrites[0].localOnly && copyWrites[0].expiry === 1000 + SENSITIVE_CLIPBOARD_TTL_MS, 'leading zeros localOnly and one-minute native expiration')
  check(await copyMailSmartAction(link, 'link', port, () => true) === 'copied', 'explicit link copy succeeds')
  check(await copyMailSmartAction('731924', 'code', port, () => false) === 'stale' && copyWrites.length === 2, 'stale identity never writes clipboard')
  check(await copyMailSmartAction('bad code', 'code', port, () => true) === 'failed' && copyWrites.length === 2, 'invalid copy data fails closed')
  check(await copyMailSmartAction('1234-----', 'code', port, () => true) === 'failed', 'copy rejects malformed hyphen code')
  check(await copyMailSmartAction('http://example.com/verify', 'link', port, () => true) === 'failed', 'copy rejects unsafe scheme')
  let failWrites = 0
  check(await copyMailSmartAction('731924', 'code', { write: async () => { failWrites++; throw new Error('fixture') } }, () => true) === 'failed' && failWrites === 1, 'copy failure has no unprotected fallback')
  let alive = true; let finish!: () => void
  const pending = copyMailSmartAction('731924', 'code', { write: () => new Promise<void>(resolve => { finish = resolve }) }, () => alive)
  alive = false; finish(); check(await pending === 'stale', 'late copy completion cannot report success in replaced page')
  let confirms = 0; let opens = 0
  const openPort = { confirm: async (url: string) => { confirms++; return url === link }, open: async (url: string) => { opens++; return url === link } }
  check(await openMailVerificationLink(link, openPort, () => true) === 'opened' && confirms === 1 && opens === 1, 'link opens only after full-target confirmation')
  check(await openMailVerificationLink(link, { ...openPort, confirm: async () => false }, () => true) === 'cancelled' && opens === 1, 'cancel never opens')
  check(await openMailVerificationLink(link, openPort, () => false) === 'stale' && confirms === 1 && opens === 1, 'stale link never asks or opens')
  alive = true
  check(await openMailVerificationLink(link, { ...openPort, confirm: async () => { alive = false; return true } }, () => alive) === 'stale' && opens === 1, 'exit during confirmation prevents launch')
  check(await openMailVerificationLink('javascript:alert(1)', openPort, () => true) === 'failed' && confirms === 1, 'invalid link never asks or opens')
  check(await openMailVerificationLink(link, { ...openPort, open: async () => false }, () => true) === 'failed', 'browser failure reported without retry')
  Script.exit({ passed: true, assertions, networkRequests: 0, keychainAccesses: 0, storageAccesses: 0, clipboardAccesses: 0, browserLaunches: 0, note: 'copy/open ports are in-memory fakes; no real clipboard or browser operation' })
}
main().catch(error => Script.exit({ passed: false, assertions, error: String(error) }))
