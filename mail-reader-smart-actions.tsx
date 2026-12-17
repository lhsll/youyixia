import { VStack, HStack, Text, Button, Image, useMemo, useState, useRef, useEffect } from 'scripting'
import type { ReaderMessage } from './reader-model'
import { extractMailSmartActions, copyMailSmartAction, openMailVerificationLink } from './mail-smart-actions'
import type { MailSmartActions } from './mail-smart-actions'
import { spark } from './spark-theme'

const STALE_ACTION_NOTICE = '账户或缓存状态已变化，请重新打开邮件后再操作。'

/** Pure derivation from the already-open mail. Never fetch bodies, links, or remote images. */
export function ReaderSmartActions({ mail, identity, accountLabel = '', preview = false, current }: { mail: ReaderMessage; identity: string; accountLabel?: string; preview?: boolean; current: () => boolean }) {
  const input = useMemo(() => ({ subject: mail.subject, bodyText: mail.bodyText, bodyHtml: mail.bodyHtml, recipientHints: [mail.toAddress || '', accountLabel] }), [mail.subject, mail.bodyText, mail.bodyHtml, mail.toAddress, accountLabel])
  const [derived, setDerived] = useState<{ input: typeof input; result: MailSmartActions } | null>(null)
  // Yield the initial native view construction; no persistent LRU of sensitive findings.
  useEffect(() => {
    let alive = true
    const timer = setTimeout(() => { const result = extractMailSmartActions(input); if (alive) setDerived({ input, result }) }, 0)
    return () => { alive = false; clearTimeout(timer) }
  }, [input])
  const result = derived?.input === input ? derived.result : null
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef(identity); active.current = identity
  const mounted = useRef(true); const pending = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { setNotice('') }, [identity])
  const isSamePage = (key: string) => mounted.current && active.current === key
  const isCurrent = (key: string) => isSamePage(key) && current()
  async function perform(value: string, kind: 'code' | 'link', open = false) {
    const key = identity
    if (pending.current) return
    if (!isCurrent(key)) { if (isSamePage(key)) setNotice(STALE_ACTION_NOTICE); return }
    if (preview) { await Dialog.alert({ title: '离线安全操作示例', message: '合成预览不会写入剪贴板，也不会打开链接或连接真实账户。' }); return }
    pending.current = true; setBusy(true); setNotice('')
    try {
      if (open) {
        const status = await openMailVerificationLink(value, {
          confirm: url => Dialog.confirm({ title: '打开邮件中的确认链接？', message: `${url}\n\n请核对真实域名和完整地址。自动识别不代表可信；链接可能直接登录、重置密码或确认账户，继续可能产生访问记录或完成操作。`, confirmLabel: '交给浏览器', cancelLabel: '取消' }),
          open: url => Safari.openURL(url),
        }, () => isCurrent(key))
        if (isSamePage(key)) setNotice(!isCurrent(key) || status === 'stale' ? STALE_ACTION_NOTICE : status === 'failed' ? '链接未打开，请核对原文后重试。' : '')
      } else {
        const status = await copyMailSmartAction(value, kind, { write: (text, options) => Pasteboard.setItems([{ 'public.plain-text': text } as Pasteboard.Item], options) }, () => isCurrent(key))
        if (isSamePage(key)) setNotice(!isCurrent(key) || status === 'stale' ? STALE_ACTION_NOTICE : status === 'copied' ? '已复制 · 仅本机，1 分钟后由系统到期清除' : status === 'failed' ? '复制未完成，未改用无保护的剪贴板写入。' : '')
      }
    } finally { pending.current = false; if (isSamePage(key)) setBusy(false) }
  }
  if (!result || (!result.code && !result.links.length && !result.ambiguousCode && !result.limited)) return null
  return <VStack alignment="leading" spacing={10} padding={{ horizontal: 16, vertical: 12 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }} accessibilityIdentifier="seek-reader-smart-actions">
    <HStack spacing={6}><Image systemName="number.square" foregroundStyle={spark.blue} accessibilityHidden /><Text font="subheadline" fontWeight="semibold">验证码与确认链接</Text></HStack>
    {result.code ? <VStack alignment="leading" spacing={2}>
      <Text font="title2" fontWeight="semibold" monospaced textSelection accessibilityLabel={'本地识别的验证码 ' + result.code}>{result.code}</Text>
      <Button title="复制验证码" systemImage="doc.on.doc" action={() => { void perform(result.code, 'code') }} disabled={busy} buttonStyle="plain" foregroundStyle={spark.blue} font="subheadline" frame={{ minHeight: 44 }} accessibilityHint="仅复制到本机剪贴板，一分钟后到期；不会提交验证码或标记已读" />
    </VStack> : null}
    {result.links.map((link, index) => <VStack key={link.url} alignment="leading" spacing={2}>
      <Text font="subheadline" textSelection fixedSize={{ horizontal: false, vertical: true }} accessibilityLabel={'实际目标域名 ' + link.host}>{`${result.links.length > 1 ? '链接 ' + (index + 1) + ' · ' : '实际目标 · '}${link.host}`}</Text>
      <HStack spacing={20}>
        <Button title="复制链接" systemImage="doc.on.doc" action={() => { void perform(link.url, 'link') }} disabled={busy} buttonStyle="plain" foregroundStyle={spark.blue} font="subheadline" frame={{ minHeight: 44 }} accessibilityLabel={'复制确认链接，目标 ' + link.host} />
        <Button title="查看并打开…" systemImage="arrow.up.right.square" action={() => { void perform(link.url, 'link', true) }} disabled={busy} buttonStyle="plain" foregroundStyle={spark.blue} font="subheadline" frame={{ minHeight: 44 }} accessibilityLabel={'核对完整链接后打开，目标 ' + link.host} />
      </HStack>
    </VStack>)}
    {result.ambiguousCode ? <Text font="caption" foregroundStyle={spark.secondary}>检测到多个验证码候选，未自动选择；请直接核对原文。</Text> : null}
    {result.limited ? <Text font="caption" foregroundStyle={spark.secondary}>正文超过本次本地识别预算，部分内容未识别；请直接核对原文。</Text> : null}
    <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>本地识别，不上传或自动打开。验证码可能已过期；请核对原文与目标域名。复制仅留本机 1 分钟，请注意屏幕和剪贴板隐私。</Text>
    {notice ? <Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>{notice}</Text> : null}
  </VStack>
}
