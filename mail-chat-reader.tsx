import { Navigation, NavigationStack, Text, useEffect, useRef, useState } from 'scripting'
import type { MailChatReference } from './mail-chat-core'
import type { MailChatReaderContent } from './mail-chat-source'
import { SparkReader, ReaderSection } from './spark-reader'
import { getReadingPreferences } from './preferences'
import { spark } from './spark-theme'

export type MailChatReaderProps = {
  reference: MailChatReference
  read: (current: () => boolean, force: boolean) => Promise<MailChatReaderContent>
  current: () => boolean
  appearance?: 'light' | 'dark'
  preview?: boolean
}
const STALE = '账户或邮件状态已变化，请返回 AI 助理后重新查询。'
const UNAVAILABLE = '暂时无法读取完整邮件。邮件可能已移动、删除，或邮箱连接不可用；可点击重试。'

/** Nested read-only presentation: never replaces the chat or uploads the full body to AI. */
export function MailChatReader({ reference, read, current, appearance, preview = false }: MailChatReaderProps) {
  const dismiss = Navigation.useDismiss()
  const [content, setContent] = useState<MailChatReaderContent | null>(null)
  const [loading, setLoading] = useState(true), [error, setError] = useState('')
  const [reading] = useState(() => preview ? { rich: true, remoteImages: false } : getReadingPreferences())
  const [showRich, setShowRich] = useState(reading.rich)
  const mounted = useRef(true), sequence = useRef(0), pending = useRef(false)
  const host = useRef(current); host.current = current
  const port = useRef(read); port.current = read
  function pageCurrent() { try { return mounted.current && host.current() } catch { return false } }
  async function load(force = false) {
    if (!mounted.current || pending.current) return
    if (!pageCurrent()) { setContent(null); setError(STALE); setLoading(false); return }
    const token = ++sequence.current
    const samePage = () => mounted.current && sequence.current === token
    const valid = () => samePage() && pageCurrent()
    pending.current = true; setLoading(true); setError(''); setContent(null)
    try {
      const full = await port.current(valid, force)
      if (!valid()) { if (samePage()) setError(STALE); return }
      setContent(full)
    } catch {
      if (samePage()) setError(pageCurrent() ? UNAVAILABLE : STALE)
    } finally {
      if (samePage()) { pending.current = false; setLoading(false) }
    }
  }
  function close() { mounted.current = false; sequence.current++; pending.current = false; dismiss() }
  useEffect(() => {
    mounted.current = true; void load()
    return () => { mounted.current = false; sequence.current++; pending.current = false }
  }, [reference.item.key])
  const item = reference.item
  const header = { subject: item.subject, fromName: item.fromName, fromAddress: item.fromAddress, receivedAt: item.receivedAt, isRead: item.isRead, isFlagged: item.isFlagged }
  return <NavigationStack preferredColorScheme={appearance}><SparkReader
    mail={content?.mail || header} plainText={content?.plainText || (error ? '完整正文尚未读取；这里不会将 AI 摘录冒充完整邮件。' : '')}
    inlineImages={content?.inlineImages} renderContext={content?.renderContext} languageCurrent={pageCurrent}
    accountLabel={item.accountLabel} loading={loading} error={error} preview={preview} readOnly
    readOnlyHint="AI 助理来源 · 只读查看，不会发送、删除、归档或修改已读与星标。"
    showRich={showRich} remoteImages={reading.remoteImages} setShowRich={setShowRich}
    onBack={close} backLabel="返回 AI 助理" retry={() => { void load(true) }} onRead={() => {}} onFlag={() => {}}
    recovery={<ReaderSection><Text font="caption" foregroundStyle={spark.secondary} fixedSize={{ horizontal: false, vertical: true }}>{`${item.folderLabel || '位置未核实'} · 完整邮件按需读取，返回后继续当前对话。`}</Text>{error ? <Text font="subheadline" foregroundStyle={spark.secondary} textSelection accessibilityIdentifier="seek-chat-reader-error" fixedSize={{ horizontal: false, vertical: true }}>{error}</Text> : null}</ReaderSection>}
  /></NavigationStack>
}
export default MailChatReader
