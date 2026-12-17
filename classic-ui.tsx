import { Navigation, NavigationStack, NavigationLink, List, Form, Section, Text, Button, TextField, SecureField, Picker, Toggle, VStack, HStack, Image, ProgressView, useState, useEffect, useRef } from 'scripting'
import { LIST_LIMIT, Mailbox, Mail, UnreadMail, Attachment, Folder, Tag, getKey, saveKey, clearKey, getMailboxes, listMails, getMailForReader, setRead, setFlag, listUnread, listAttachments, downloadAttachment, deleteMail, listFolders, listTags, listSignatures, Signature, sendMail, hasPendingSend, acknowledgePendingSend, SeekMailError } from './api'
import { ManagementHome, MailOrganizationView } from './management'
import { SparkReader, ReaderSection } from './spark-reader'
import { ReaderDraft, readerDraft } from './reader-model'
import { MailLanguageEntry } from './mail-language-entry'
import { MailLanguageSettings } from './mail-language-settings'
import { applyClassicMailUpdate, removeClassicMail, applyUnreadReaderUpdate } from './classic-mail-state'
import { getReadingPreferences, saveReadingPreferences, safeFilename, byteLabel } from './preferences'
import { plainBody } from './mail/richtext'
import { seekCacheScope, cacheGeneration } from './mail-cache-bridge'
import type { ReaderRenderContext } from './mail-render-cache'
import { clearSenderImageTrust, IMAGE_PRIVACY_WARNING } from './mail-image-policy'
import { mailboxDisplayName } from './mailbox-labels'

export { plainBody }
import { ExternalAccountsView } from './external-ui'

import { spark, sparkAccent as accent } from './spark-theme'
const folders = [{ id: 'inbox', title: '收件箱' }, { id: 'spam', title: '垃圾邮件' }, { id: 'trash', title: '回收站' }]
function message(e: unknown): string { return e instanceof Error ? e.message : '操作未完成，请稍后重试。' }
export function dateLabel(value?: string): string {
  if (!value) return ''
  const d = new Date(value)
  return isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
export function addresses(text: string): string[] { return text.split(/[,;，；\n]+/).map(s => s.trim()).filter(Boolean) }
export function validAddress(text: string): boolean { return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(text) }
function Notice({ title, detail, symbol = 'info.circle' }: { title: string; detail: string; symbol?: string }) {
  return <VStack alignment="leading" spacing={8} padding={{ vertical: 16 }}>
    <Image systemName={symbol} font="title2" foregroundStyle={accent} accessibilityHidden />
    <Text font="headline">{title}</Text><Text font="subheadline" foregroundStyle="secondaryLabel">{detail}</Text>
  </VStack>
}
function ErrorNotice({ text, retry }: { text: string; retry?: () => void }) {
  return <Section><Notice title="暂时无法完成" detail={text} symbol="exclamationmark.circle" />{retry ? <Button title="重试" action={retry} frame={{ minHeight: 44 }} /> : null}</Section>
}
const sampleBoxes: Mailbox[] = [{ id: 1, address: 'hello@example.com', alias: '个人邮箱' }]
const sampleMails: Mail[] = [
  { id: 1, mailboxId: 1, fromAddress: 'team@example.com', fromName: 'Seek Mail', toAddress: 'hello@example.com', subject: '让邮件回到简单', bodyText: '这是界面预览中的示例邮件。真实邮件只会在你配置 API Key 后加载。\n\n轻松切换邮箱，按需搜索，安静地阅读。', isRead: false, isFlagged: true, receivedAt: '2026-11-28T00:30:00+08:00' },
  { id: 2, mailboxId: 1, fromAddress: 'notes@example.com', fromName: '工作笔记', subject: '关于下一次出发', bodyText: '把重要的信息留在眼前，其他的稍后再说。', isRead: true, receivedAt: '2026-11-27T21:15:00+08:00' },
  { id: 3, mailboxId: 1, fromAddress: 'friend@example.com', fromName: '一位朋友', subject: '周末见', bodyText: '等你有空的时候，回一封信吧。', isRead: false, receivedAt: '2026-11-27T16:40:00+08:00' }
]

export function Settings({ connected, onChange, preview = false, richHtml = true, remoteImages = false, onReadingChange }: { connected: boolean; onChange: (boxes: Mailbox[] | null) => void; preview?: boolean; richHtml?: boolean; remoteImages?: boolean; onReadingChange?: (rich: boolean, remoteImages: boolean) => void }) {
  const dismiss = Navigation.useDismiss()
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [rich, setRich] = useState(richHtml)
  const [remote, setRemote] = useState(remoteImages)
  const locked = useRef(false)
  async function connect() {
    if (locked.current || preview) return
    locked.current = true; setBusy(true); setError('')
    try {
      const input = key.trim()
      if (!/^sk_live_\S+$/.test(input)) throw new Error('请输入以 sk_live_ 开头的 API Key，不要填写网页登录密码。')
      const boxes = await getMailboxes(input)
      saveKey(input); setKey(''); onChange(boxes); dismiss()
    } catch (e) { setError(message(e)) } finally { locked.current = false; setBusy(false) }
  }
  const readingLock = useRef(false)
  async function updateReading(nextRich: boolean, nextRemote: boolean) {
    if (readingLock.current) return
    readingLock.current = true
    try {
      if (nextRemote && !remote && !await Dialog.confirm({ title: '为所有邮件自动加载图片？', message: IMAGE_PRIVACY_WARNING + '\n建议保持关闭，在阅读器中按次或按发件人许可。', confirmLabel: '开启自动加载', cancelLabel: '保持关闭' })) return
      if (preview) { setRich(nextRich); setRemote(nextRemote); return }
      saveReadingPreferences({ rich: nextRich, remoteImages: nextRemote }); setRich(nextRich); setRemote(nextRemote); onReadingChange?.(nextRich, nextRemote)
    } catch (e) { setError(message(e)) } finally { readingLock.current = false }
  }
  async function clearImagePermissions() {
    if (!await Dialog.confirm({ title: '清除所有发件人图片许可？', message: '之后需要在阅读器中重新许可。不会删除邮件；全局自动加载开关保持不变。', confirmLabel: '清除许可', cancelLabel: '取消' })) return
    try { if (!preview) clearSenderImageTrust(); await Dialog.alert({ title: '图片许可已清除', message: preview ? '仅离线示例，未访问本地存储。' : '重新打开邮件后生效。' }) } catch (e) { setError(message(e)) }
  }
  async function disconnect() {
    if (locked.current || preview) return
    locked.current = true
    try {
      if (await Dialog.confirm({ title: '移除本机密钥？', message: '清除本机保存的 API Key 和当前界面中的邮件，不会删除服务器邮件或撤销服务器密钥。', confirmLabel: '移除', cancelLabel: '取消' })) {
        clearKey(); setKey(''); onChange(null); dismiss()
      }
    } catch (e) { setError(message(e)) } finally { locked.current = false }
  }
  return <NavigationStack><Form navigationTitle="连接与隐私" navigationBarTitleDisplayMode="inline" tint={accent} interactiveDismissDisabled={busy} toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} foregroundStyle={accent} disabled={busy} /> }}>
    <Section><Notice title={connected ? '已配置 API Key' : '连接你的邮箱'} detail="这是独立的 NodeSeek Mail 客户端。请在网站的开发者控制台创建 API Key，再在这里安全输入。" symbol="envelope.badge.shield.half.filled" /></Section>
    <Section header={<Text>API Key</Text>} footer={<Text>密钥保存在本机 Keychain，不写入脚本文件、不经聊天传递。替换密钥前会先验证邮箱列表读取权限。</Text>}>
      <SecureField title={connected ? '输入新密钥以替换' : 'sk_live_…'} value={key} onChanged={setKey} textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || preview} />
      <Button title={busy ? '正在验证…' : '验证并保存'} action={() => { void connect() }} disabled={busy || !/^sk_live_\S+$/.test(key.trim()) || preview} frame={{ minHeight: 44 }} />
      {busy ? <ProgressView /> : null}
    </Section>
    {error ? <ErrorNotice text={error} /> : null}
    <Section title="按需授权">
      <Text font="subheadline">连接与阅读：mailbox:read、mail:read</Text>
      <Text font="subheadline">标记已读和星标：mail:manage</Text>
      <Text font="subheadline">发送：mail:send</Text>
      <Text font="subheadline">附件下载：attachment:read；独立上传：attachment:write</Text>
      <Text font="subheadline">邮箱创建/释放/恢复：mailbox:write</Text>
      <Text font="subheadline">文件夹、标签、联系人、规则、签名：对应的 folder / tag / contact / filter / signature :read 或 :write</Text>
      <Text font="subheadline">存储与配额：storage:read</Text>
    </Section>
    <Section title="阅读隐私"><Button title="清除发件人图片许可" action={() => { void clearImagePermissions() }} frame={{ minHeight: 44 }} /><Toggle title="显示邮件富文本" systemImage="doc.richtext" value={rich} onChanged={(v: boolean) => updateReading(v, v ? remote : false)} disabled={busy} /><Toggle title="自动加载远程图片" systemImage="photo" value={remote} onChanged={(v: boolean) => updateReading(rich, v)} disabled={busy || !rich} /><Text font="caption" foregroundStyle="secondaryLabel">远程图片默认关闭，可按次或按发件人许可；蜂窝、计费与低数据网络会暂缓自动加载。邮件脚本、表单与嵌入对象禁用；受支持的链接需确认后交给系统。</Text><Text font="subheadline">当前偏好：{rich ? remote ? '富文本 + 自动远程图片' : '富文本 + 不加载远程图片' : '纯文本'}</Text></Section>
    <Section><NavigationLink destination={<MailLanguageSettings preview={preview} />}><Text>翻译与写作</Text></NavigationLink></Section>
    <Section title="隐私约定"><Text font="subheadline">邮箱 API 密钥仅发往 seek.li；可选 AI 服务使用独立密钥，每次确认后只发送工作台选定文字，不附带邮箱凭据。开启远程图片后，隔离阅读器也会向图片服务器请求图片，但不会附带 API Key。开启本地缓存后，按保留策略保存加密的邮件副本，全文索引只在内存；容量与天数可在“同步与本地缓存”调整。移除或替换密钥会让旧缓存失效。下载经系统导出面板保存。</Text><Text font="subheadline" foregroundStyle="secondaryLabel">浏览器登录不等于配置 API Key。官方公开规范尚未定义附件上传与发信关联字段，邮箱设置写入字段也未定义，因此这些入口不会猜测实现。</Text></Section>
    {connected ? <Section><Button title="移除本机密钥" role="destructive" action={() => { void disconnect() }} disabled={busy || preview} frame={{ minHeight: 44 }} /></Section> : null}
  </Form></NavigationStack>
}

export function Composer({ boxes, initialMailbox, initialDraft, preview = false, appearance }: { boxes: Mailbox[]; initialMailbox?: number; initialDraft?: ReaderDraft; preview?: boolean; appearance?: 'light' | 'dark' }) {
  const dismiss = Navigation.useDismiss()
  const enabled = boxes.filter(b => !b.sendDisabled)
  const [mailbox, setMailbox] = useState(enabled.some(b => b.id === initialMailbox) ? initialMailbox! : (enabled[0]?.id || 0))
  const [to, setTo] = useState(initialDraft?.to || ''); const [cc, setCc] = useState(''); const [bcc, setBcc] = useState('')
  const [subject, setSubject] = useState(initialDraft?.subject || ''); const [body, setBody] = useState(initialDraft?.body || '')
  const [busy, setBusy] = useState(false); const [sent, setSent] = useState(false); const [error, setError] = useState(''); const [uncertain, setUncertain] = useState(() => preview ? false : hasPendingSend())
  const [signatures, setSignatures] = useState<Signature[]>([]); const [signatureId, setSignatureId] = useState(0)
  const lock = useRef(false)
  const languageIdentity = useRef('')
  function languageCurrent(): boolean {
    if (lock.current || preview) return preview && !lock.current
    const scope = seekCacheScope(getKey())
    if (!scope) return false
    if (!languageIdentity.current) languageIdentity.current = scope
    return languageIdentity.current === scope
  }
  const dirty = !!(to || cc || bcc || subject || body)
  async function close() {
    if (lock.current) return
    if (!dirty || sent || await Dialog.confirm({ title: '放弃这封邮件？', message: '本次撰写内容尚未保存，关闭后会丢失。', confirmLabel: '放弃', cancelLabel: '继续编辑' })) dismiss(sent)
  }
  async function send() {
    if (lock.current || preview || sent || uncertain) return
    lock.current = true; setBusy(true); setError('')
    try {
      const target = enabled.find(b => b.id === mailbox)
      const tos = addresses(to), ccs = addresses(cc), bccs = addresses(bcc)
      if (!target) throw new Error('请先选择一个允许发信的邮箱。')
      if (!tos.length || [...tos, ...ccs, ...bccs].some(v => !validAddress(v))) throw new Error('请检查收件人、抄送和密送地址。多个地址用逗号或分号分隔。')
      if (!subject.trim()) throw new Error('请填写邮件主题。')
      if (!body.trim()) throw new Error('请填写邮件正文。')
      const summary = `发件人：${target.address}\n收件人：${tos.join(', ')}${ccs.length ? '\n抄送：' + ccs.join(', ') : ''}${bccs.length ? '\n密送：' + bccs.join(', ') : ''}\n主题：${subject}\n\n将向以上地址真实发送邮件。`
      if (!await Dialog.confirm({ title: '确认发送', message: summary, confirmLabel: '发送邮件', cancelLabel: '返回编辑' })) return
      await sendMail({ mailboxId: mailbox, to: tos, cc: ccs.length ? ccs : undefined, bcc: bccs.length ? bccs : undefined, subject: subject.trim(), bodyText: body })
      setSent(true); setBody(''); setTo(''); setCc(''); setBcc(''); setSubject('')
    } catch (e) {
      setError(message(e))
      if (e instanceof SeekMailError && ['timeout', 'network', 'server', 'unknown', 'redirect'].includes(e.code)) setUncertain(true)
    } finally { lock.current = false; setBusy(false) }
  }
  async function unlockSend() {
    if (lock.current || preview) return
    lock.current = true
    try {
      if (await Dialog.confirm({ title: '已核对网站记录？', message: '仅当你已检查网站的已发送记录，确认没有这封邮件时才解锁。再次发送可能产生重复邮件。', confirmLabel: '已核对，解锁发送', cancelLabel: '暂不发送' })) { acknowledgePendingSend(); setUncertain(false); setError('') }
    } catch (e) { setError(message(e)) } finally { lock.current = false }
  }
  async function loadSignatures() {
    if (preview || lock.current || sent) return
    lock.current = true; setBusy(true); setError('')
    try { setSignatures(await listSignatures()) } catch (e) { setError(message(e)) } finally { lock.current = false; setBusy(false) }
  }
  function insertSignature() {
    const selected = signatures.find(s => s.id === signatureId)
    if (!selected || busy || sent || preview || !selected.contentText) return
    setBody(old => `${old}${old.trim() ? '\n\n' : ''}${selected.contentText}`)
    setSignatureId(0)
  }
  return <NavigationStack preferredColorScheme={appearance}><List navigationTitle="写邮件" navigationBarTitleDisplayMode="inline" listStyle="plain" scrollContentBackground="hidden" background={spark.background} tint={accent} interactiveDismissDisabled={!preview} toolbar={{ cancellationAction: <Button title={sent ? '完成' : '取消'} action={() => { void close() }} foregroundStyle={accent} disabled={busy} />, primaryAction: <Button title={busy ? '处理中…' : '发送'} action={() => { void send() }} disabled={busy || sent || uncertain || preview || !enabled.length} foregroundStyle={accent} /> }}>
    {preview ? <Section><Text foregroundStyle="secondaryLabel">界面预览 · 不会发送邮件</Text></Section> : null}
    {sent ? <Section><Notice title="请求已成功提交" detail="服务器已返回成功。最终送达情况请以网站中的已发送记录为准，点左上角「完成」返回。" symbol="checkmark.circle" /></Section> : null}
    {uncertain ? <Section><Notice title="请先核对发送结果" detail="为避免重复发送，已锁定发送按钮。请在网站检查已发送记录后，再决定是否需要重发。" symbol="exclamationmark.circle" /><Button title="已核对，解锁发送" action={() => { void unlockSend() }} frame={{ minHeight: 44 }} /></Section> : null}
    <Section>
      <Picker title="发件人" value={mailbox} onChanged={(v: number) => setMailbox(v)} disabled={busy || sent}>{enabled.map(b => <Text key={b.id} tag={b.id}>{b.address}</Text>)}</Picker>
      <TextField title="收件人" value={to} onChanged={setTo} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || sent} />
      <TextField title="抄送（可选）" value={cc} onChanged={setCc} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || sent} />
      <TextField title="密送（可选）" value={bcc} onChanged={setBcc} keyboardType="emailAddress" textInputAutocapitalization="never" autocorrectionDisabled disabled={busy || sent} />
    </Section>
    <Section><TextField title="主题" value={subject} onChanged={setSubject} font="headline" disabled={busy || sent} /><TextField title="写下正文…" axis="vertical" value={body} onChanged={setBody} font="body" lineLimit={{ min: 8, max: 20 }} listRowSeparator="hidden" disabled={busy || sent} /></Section>
    <Section footer={<Text>先预览结果，确认后仅替换正文。不改主题与收件人，不会自动发送邮件。</Text>}><MailLanguageEntry text={body} mode="writing" preview={preview} disabled={busy || sent || uncertain} current={languageCurrent} onApply={setBody} /></Section>
    <Section header={<Text>签名（可选）</Text>} footer={<Text>需要 signature:read；仅手动插入纯文本，不自动套用 HTML 或默认签名。</Text>}><Button title="读取服务器签名" action={() => { void loadSignatures() }} disabled={busy || sent || preview} frame={{ minHeight: 44 }} />{signatures.length ? <Picker title="选择签名" value={signatureId} onChanged={(v: number) => setSignatureId(v)} disabled={busy || sent}><Text tag={0}>不插入</Text>{signatures.filter(s => !s.mailboxId || s.mailboxId === mailbox).map(s => <Text key={s.id} tag={s.id}>{s.name}</Text>)}</Picker> : null}{signatureId ? <Button title="插入到正文末尾" action={insertSignature} disabled={busy || sent || preview} frame={{ minHeight: 44 }} /> : null}</Section>
    {busy ? <Section><ProgressView /><Text font="caption">请勿重复点击发送。</Text></Section> : null}
    {error ? <ErrorNotice text={error} /> : null}
    {!enabled.length ? <Section><Text>没有允许发信的邮箱，请到网站检查邮箱设置。</Text></Section> : null}
    <Section><Text font="caption" foregroundStyle="secondaryLabel">纯文本邮件 · 不含附件 · 未保存本地草稿。网络异常时请先核对网站已发送记录，避免重复发送。</Text></Section>
  </List></NavigationStack>
}

function MailRow({ mail }: { mail: Mail }) {
  return <HStack alignment="top" spacing={8} padding={{ vertical: 8 }}>
    <Image systemName={mail.isRead ? 'envelope.open' : 'envelope.badge.fill'} foregroundStyle={mail.isRead ? 'secondaryLabel' : accent} frame={{ width: 24 }} accessibilityLabel={mail.isRead ? '已读' : '未读'} />
    <VStack alignment="leading" spacing={4} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
      <HStack alignment="firstTextBaseline" spacing={8}><Text font="headline" fontWeight={mail.isRead ? 'regular' : 'semibold'} lineLimit={1} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{mail.fromName || mail.fromAddress || '未知发件人'}</Text><Text font="caption" foregroundStyle="secondaryLabel">{dateLabel(mail.receivedAt || mail.createdAt)}</Text></HStack>
      <Text font="subheadline" fontWeight={mail.isRead ? 'regular' : 'semibold'} lineLimit={1}>{mail.subject || '（无主题）'}</Text>
      <Text font="subheadline" foregroundStyle="secondaryLabel" lineLimit={2}>{plainBody(mail).replace(/\s+/g, ' ').trim() || '打开查看邮件内容'}</Text>
      {mail.isFlagged || mail.hasAttachments ? <HStack spacing={8}>{mail.isFlagged ? <Image systemName="star.fill" font="caption" foregroundStyle={accent} accessibilityLabel="已星标" /> : null}{mail.hasAttachments ? <Image systemName="paperclip" font="caption" foregroundStyle="secondaryLabel" accessibilityLabel="有附件" /> : null}</HStack> : null}
    </VStack>
  </HStack>
}

export function MailDetail({ id, sample, preview = false, expectedMailboxId, mailboxes = [], onUpdate, onDeleted, onBack, onComplete, completeLabel, completeHint, onDeleteAction, inboxBusy = false, inboxLocked = false, onInboxUnlock }: { id: number; sample?: Mail; preview?: boolean; expectedMailboxId?: number; mailboxes?: Mailbox[]; onUpdate: (mail: Mail) => void; onDeleted?: (id: number) => void; onBack?: () => void; onComplete?: () => void; completeLabel?: string; completeHint?: string; onDeleteAction?: () => void; inboxBusy?: boolean; inboxLocked?: boolean; onInboxUnlock?: () => void }) {
  const dismiss = Navigation.useDismiss()
  const [mail, setMail] = useState<Mail | null>(preview ? sample || null : null)
  const [loading, setLoading] = useState(!preview); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [operationError, setOperationError] = useState('')
  const [attachments, setAttachments] = useState<Attachment[] | null>(null); const [attachmentError, setAttachmentError] = useState(''); const [downloadState, setDownloadState] = useState<Record<number, string>>({})
  const [reading] = useState(() => preview ? { rich: true, remoteImages: false } : getReadingPreferences()); const [showRich, setShowRich] = useState(() => preview ? true : getReadingPreferences().rich); const [uncertain, setUncertain] = useState(false)
  const seq = useRef(0); const lock = useRef(false)
  const [renderContext, setRenderContext] = useState<ReaderRenderContext | undefined>(undefined)
  async function load(force = false) {
    if (preview) return
    const n = ++seq.current; setLoading(true); setError('')
    try { const scope = seekCacheScope(getKey()), generation = cacheGeneration(scope); const result = await getMailForReader(id, force); if (expectedMailboxId !== undefined && result.mailboxId !== expectedMailboxId) throw new SeekMailError('邮件不属于当前所选邮箱，已停止显示。', 'unknown'); if (n === seq.current) { setRenderContext({ scope, id: String(id), generation, meta: { receivedAt: result.receivedAt || result.createdAt, isRead: result.isRead, isFlagged: result.isFlagged } }); setMail(result); onUpdate(result) } } catch (e) { if (n === seq.current) setError(message(e)) } finally { if (n === seq.current) setLoading(false) }
  }
  useEffect(() => { void load(); return () => { seq.current++ } }, [id])
  async function mutate(kind: 'read' | 'flag') {
    if (!mail || lock.current || uncertain || inboxBusy || inboxLocked) return
    if (preview) { const next = { ...mail, ...(kind === 'read' ? { isRead: !mail.isRead } : { isFlagged: !mail.isFlagged }) }; setMail(next); onUpdate(next); return }
    lock.current = true; setBusy(true); setOperationError('')
    try { const next = { ...mail }; if (kind === 'read') { next.isRead = !mail.isRead; await setRead(id, next.isRead) } else { next.isFlagged = !mail.isFlagged; await setFlag(id, next.isFlagged) }; setMail(next); onUpdate(next) }
    catch (e) { setOperationError(message(e)); if (e instanceof SeekMailError && ['timeout', 'network', 'server', 'unknown', 'redirect'].includes(e.code)) setUncertain(true) } finally { lock.current = false; setBusy(false) }
  }
  async function loadAttachments() {
    if (preview || lock.current) return
    lock.current = true; setBusy(true); setAttachmentError('')
    try { setAttachments(await listAttachments(id)) } catch (e) { setAttachmentError(message(e)) } finally { lock.current = false; setBusy(false) }
  }
  async function exportAttachment(attachment: Attachment) {
    if (preview || lock.current || uncertain) return
    lock.current = true; setBusy(true); setAttachmentError(''); setDownloadState(old => ({ ...old, [attachment.index]: '正在下载…' }))
    try { const data = await downloadAttachment(id, attachment.index, attachment.size); const exported = await DocumentPicker.exportFiles({ files: [{ data, name: safeFilename(attachment.filename) }] }); setDownloadState(old => ({ ...old, [attachment.index]: exported.length ? '已交给系统保存' : '已取消导出' })) }
    catch (e) { setAttachmentError(message(e)); setDownloadState(old => ({ ...old, [attachment.index]: '下载失败' })) }
    finally { lock.current = false; setBusy(false) }
  }
  async function removeMail() {
    if (!mail || lock.current || uncertain || inboxBusy || inboxLocked) return
    if (preview) { onDeleted?.(id); if (onBack) onBack(); else dismiss(); return }
    lock.current = true; setOperationError('')
    try { if (!await doubleConfirmMail()) return; setBusy(true); await deleteMail(id); onDeleted?.(id); if (onBack) onBack(); else dismiss() } catch (e) { setOperationError(message(e)); if (e instanceof SeekMailError && ['timeout', 'network', 'server', 'unknown', 'redirect'].includes(e.code)) setUncertain(true) } finally { lock.current = false; setBusy(false) }
  }
  async function doubleConfirmMail(): Promise<boolean> {
    if (!await Dialog.confirm({ title: '删除这封邮件？', message: '这是服务器删除操作。邮件将从当前账号中移除，客户端不会自动重试。', confirmLabel: '继续', cancelLabel: '取消' })) return false
    return Dialog.confirm({ title: '最后确认删除', message: '请确认你不再需要这封邮件，并且接受官方删除接口可能不可恢复。', confirmLabel: '删除邮件', cancelLabel: '取消' })
  }
  async function unlock() { if (await Dialog.confirm({ title: '已核对服务器记录？', message: '仅当网页端确认上一操作没有执行时解锁。', confirmLabel: '解锁', cancelLabel: '保持锁定' })) { setUncertain(false); setOperationError('') } }
  const box = mail ? mailboxes.find(value => value.id === mail.mailboxId) : undefined
  async function composeFrom(kind: 'reply' | 'forward') {
    if (!mail || !box || box.sendDisabled || busy || inboxBusy) return
    await Navigation.present({ element: <Composer boxes={[box]} initialMailbox={box.id} initialDraft={readerDraft(kind, { ...mail, receivedAt: mail.receivedAt || mail.createdAt }, plainBody(mail))} preview={preview} />, isModalInPresentation: !preview })
  }
  return <SparkReader renderContext={renderContext} languageCurrent={() => preview || !!renderContext?.scope && renderContext.scope === seekCacheScope(getKey())} mail={mail ? { ...mail, receivedAt: mail.receivedAt || mail.createdAt } : null} plainText={mail ? plainBody(mail) : ''} accountLabel={box?.address} loading={loading} busy={busy || inboxBusy} error={error} operationError={operationError} preview={preview} uncertain={uncertain || inboxLocked} showRich={showRich} remoteImages={reading.remoteImages} setShowRich={setShowRich} onBack={onBack} retry={() => { void load(true) }} onRead={() => { void mutate('read') }} onFlag={() => { void mutate('flag') }} onComplete={onComplete} completeLabel={completeLabel} completeHint={completeHint} onDelete={onDeleteAction || (() => { void removeMail() })} onReply={box && !box.sendDisabled ? () => { void composeFrom('reply') } : undefined} onForward={box && !box.sendDisabled ? () => { void composeFrom('forward') } : undefined}
    organize={mail ? <NavigationLink title="整理邮件与标签" destination={<MailOrganizationView mail={mail} preview={preview} onUpdate={next => { setMail(next); onUpdate(next) }} />} disabled={busy || uncertain || inboxBusy || inboxLocked} /> : undefined}
    recovery={inboxLocked ? <ReaderSection title="操作结果待核对"><Text font="subheadline" foregroundStyle={spark.secondary}>请先到服务商核对上一操作。写操作已锁定，不会自动重试。</Text><Button title="已核对，解锁" action={onInboxUnlock || (() => {})} disabled={!onInboxUnlock} frame={{ minHeight: 44 }} /></ReaderSection> : uncertain ? <ReaderSection title="操作结果待核对"><Text font="subheadline" foregroundStyle={spark.secondary}>服务器可能已处理。先去网页端核对，再解锁写操作；不会自动重试。</Text><Button title="已核对网页，解锁" action={() => { void unlock() }} frame={{ minHeight: 44 }} /></ReaderSection> : undefined}
    attachments={mail?.hasAttachments ? <ReaderSection title="附件"><Button title="读取附件信息" systemImage="paperclip" action={() => { void loadAttachments() }} disabled={busy || preview} frame={{ minHeight: 44 }} /><VStack alignment="leading" spacing={12}>{attachments?.map(a => <VStack key={a.index} alignment="leading" spacing={4}><Text textSelection>{a.filename || `附件 ${a.index}`}</Text><Text font="caption" foregroundStyle={spark.secondary}>{a.contentType + ' · ' + byteLabel(a.size) + (a.isInline ? ' · 内联' : '')}</Text><Button title={downloadState[a.index] || '下载并导出'} action={() => { void exportAttachment(a) }} disabled={busy || preview || uncertain} frame={{ minHeight: 44 }} /></VStack>)}</VStack>{attachments?.length === 0 ? <Text>没有附件。</Text> : null}{attachmentError ? <Text foregroundStyle={spark.secondary}>{attachmentError}</Text> : null}<Text font="caption" foregroundStyle={spark.secondary}>单文件上限 25 MiB；下载后经系统面板保存，不自动打开。回复和转发不会自动携带附件。</Text></ReaderSection> : undefined}
  />
}

export function UnreadView({ preview = false, mailboxes = [], onUpdate, onDeleted }: { preview?: boolean; mailboxes?: Mailbox[]; onUpdate: (mail: Mail) => void; onDeleted?: (id: number, mailboxId: number) => void }) {
  const [items, setItems] = useState<UnreadMail[]>([]); const [cursor, setCursor] = useState(''); const [hasMore, setHasMore] = useState(false)
  const [activeMail, setActiveMail] = useState<UnreadMail | null>(null)
  const activeMailIndex = useRef(-1)
  const [loading, setLoading] = useState(false); const [error, setError] = useState(''); const [loaded, setLoaded] = useState(false)
  const sequence = useRef(0); const lock = useRef(false)
  async function load(more = false) {
    if (preview || lock.current) return
    lock.current = true; const n = ++sequence.current; setLoading(true); setError('')
    try {
      const result = await listUnread(more ? cursor : undefined)
      if (n !== sequence.current) return
      setItems(old => more ? [...old, ...result.data.filter(x => !old.some(y => y.id === x.id && y.mailboxId === x.mailboxId))] : result.data)
      setCursor(result.page.nextCursor); setHasMore(result.page.hasMore); setLoaded(true)
    } catch (e) { if (n === sequence.current) setError(message(e)) } finally { if (n === sequence.current) setLoading(false); lock.current = false }
  }
  useEffect(() => { void load(); return () => { sequence.current++ } }, [])
  // Own the push at list level: marking a mail read may remove its row, not its reader.
  return <List navigationTitle="全局未读" navigationBarTitleDisplayMode="inline" tint={accent} refreshable={() => load()} navigationDestination={{ isPresented: activeMail !== null, onChanged: presented => { if (!presented) setActiveMail(null) }, content: activeMail ? <MailDetail key={`${activeMail.mailboxId}:${activeMail.id}`} id={activeMail.id} preview={preview} expectedMailboxId={activeMail.mailboxId} mailboxes={mailboxes} onBack={() => setActiveMail(null)} onUpdate={mail => { if (mail.id !== activeMail.id || mail.mailboxId !== activeMail.mailboxId) return; onUpdate(mail); setItems(old => applyUnreadReaderUpdate(old, activeMail, mail, activeMailIndex.current)) }} onDeleted={id => { if (id !== activeMail.id) return; setItems(old => old.filter(item => item.id !== id || item.mailboxId !== activeMail.mailboxId)); onDeleted?.(id, activeMail.mailboxId) }} /> : <VStack /> }}>
    <Section><Text font="caption" foregroundStyle="secondaryLabel">跨全部自有邮箱与自定义文件夹；不包含垃圾邮件和回收站。验证码属于敏感内容，可长按选择复制。</Text></Section>
    {loading ? <Section><ProgressView /></Section> : null}{error ? <ErrorNotice text={error} retry={() => { void load() }} /> : null}
    {!items.length && loaded && !loading && !error ? <Section><Notice title={hasMore ? '本页未读已处理' : '未读已清空'} detail={hasMore ? '还有更多未读摘要，请继续加载下一页。' : '当前没有活跃未读邮件，下拉可重新同步。'} symbol="checkmark.circle" /></Section> : null}
    {preview ? <Section><Notice title="全局未读预览" detail="配置密钥后，可在这里按页查看真实未读摘要。" /></Section> : null}
    {items.map((item, index) => <Section key={`${item.mailboxId}:${item.id}`}><Button action={() => { activeMailIndex.current = index; setActiveMail(item) }} buttonStyle="plain"><HStack spacing={8} frame={{ maxWidth: 'infinity', alignment: 'leading' }} contentShape="rect"><VStack alignment="leading" spacing={4} frame={{ maxWidth: 'infinity', alignment: 'leading' }}><Text font="headline">{item.fromName || item.fromAddress}</Text><Text>{item.subject || '（无主题）'}</Text><Text font="caption" foregroundStyle="secondaryLabel">{item.mailboxAddress + ' · ' + dateLabel(item.receivedAt)}</Text></VStack><Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" accessibilityHidden /></HStack></Button>{item.verificationCode ? <Text font="title2" monospaced textSelection accessibilityLabel={'验证码 ' + item.verificationCode}>{item.verificationCode}</Text> : null}</Section>)}
    {hasMore ? <Button title="加载更多未读" action={() => { void load(true) }} disabled={loading} frame={{ minHeight: 44 }} /> : null}
  </List>
}

export function ClassicApp({ preview = false, setupPreview = false, appearance, initialMailboxId = 0, initialMailboxes = [], folderOnly = false }: { preview?: boolean; setupPreview?: boolean; appearance?: 'light' | 'dark'; initialMailboxId?: number; initialMailboxes?: Mailbox[]; folderOnly?: boolean }) {
  const dismiss = Navigation.useDismiss()
  const [connected, setConnected] = useState(() => preview ? !setupPreview : !!getKey())
  const [boxes, setBoxes] = useState<Mailbox[]>(initialMailboxes.length ? initialMailboxes : preview && !setupPreview ? sampleBoxes : [])
  const [boxId, setBoxId] = useState(initialMailboxId); const [folder, setFolder] = useState('inbox'); const [tagId, setTagId] = useState(0)
  const [customFolders, setCustomFolders] = useState<Folder[]>([]); const [tags, setTags] = useState<Tag[]>([]); const [catalogLoaded, setCatalogLoaded] = useState(false); const [catalogLoading, setCatalogLoading] = useState(false); const [catalogError, setCatalogError] = useState('')
  const [search, setSearch] = useState(''); const [query, setQuery] = useState('')
  const [items, setItems] = useState<Mail[]>(preview && !setupPreview ? sampleMails.filter(mail => !initialMailboxId || mail.mailboxId === initialMailboxId) : [])
  const [activeMail, setActiveMail] = useState<Mail | null>(null)
  const [offset, setOffset] = useState(0); const [total, setTotal] = useState(0); const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false); const [loaded, setLoaded] = useState(preview); const [error, setError] = useState('')
  const [reading, setReading] = useState(() => preview ? { rich: true, remoteImages: false } : getReadingPreferences())
  const [version, setVersion] = useState(0)
  const seq = useRef(0); const pageLock = useRef(false); const connectionSeq = useRef(0)
  const customId = folder.startsWith('custom:') ? Number(folder.slice(7)) : undefined
  const title = customId ? customFolders.find(f => f.id === customId)?.name || '自定义文件夹' : folders.find(f => f.id === folder)?.title || '收件箱'
  function removeFromList(id: number, mailboxId?: number) {
    if (mailboxId === undefined) return
    const next = removeClassicMail(items, id, mailboxId)
    if (next !== items) { setItems(next); setOffset(value => Math.max(0, value - 1)); setTotal(value => Math.max(0, value - 1)) }
  }
  function updateMail(mail: Mail) {
    const result = applyClassicMailUpdate(items, mail, { folder, customFolderId: customId, tagId })
    if (result.outcome === 'missing') return
    setItems(result.items)
    if (result.outcome === 'removed') { setOffset(value => Math.max(0, value - 1)); setTotal(value => Math.max(0, value - 1)) }
  }
  function changeConnection(next: Mailbox[] | null) {
    seq.current++; connectionSeq.current++; setActiveMail(null); setItems([]); setOffset(0); setTotal(0); setHasMore(false); setLoaded(false); setError(''); setLoading(false); setBoxes(next || []); setBoxId(0); setFolder('inbox'); setTagId(0); setCustomFolders([]); setTags([]); setCatalogLoaded(false); setCatalogLoading(false); setCatalogError(''); setSearch(''); setQuery(''); setConnected(next !== null); setVersion(v => v + 1)
  }
  async function settings() { await Navigation.present(<Settings connected={connected} onChange={changeConnection} preview={preview} richHtml={reading.rich} remoteImages={reading.remoteImages} onReadingChange={(rich, remoteImages) => setReading({ rich, remoteImages })} />) }
  async function loadCatalog() {
    if (preview || !connected || catalogLoading) return
    const n = connectionSeq.current; setCatalogLoading(true); setCatalogError('')
    try {
      const results = await Promise.allSettled([listFolders(), listTags()])
      if (n !== connectionSeq.current) return
      const errors: string[] = []
      if (results[0].status === 'fulfilled') { const value = results[0].value; setCustomFolders(value); if (customId && !value.some(f => f.id === customId)) setFolder('inbox') } else errors.push('文件夹：' + message(results[0].reason))
      if (results[1].status === 'fulfilled') { const value = results[1].value; setTags(value); if (tagId && !value.some(t => t.id === tagId)) setTagId(0) } else errors.push('标签：' + message(results[1].reason))
      setCatalogError(errors.join('\n')); setCatalogLoaded(true)
    } finally { if (n === connectionSeq.current) setCatalogLoading(false) }
  }
  function catalogChanged() { setVersion(v => v + 1); if (catalogLoaded) void loadCatalog() }
  async function compose() { if (!connected) return; await Navigation.present({ element: <Composer boxes={boxes} initialMailbox={boxId || undefined} preview={preview} />, isModalInPresentation: true }) }
  async function refreshBoxes() {
    if (preview || !connected) return
    const n = connectionSeq.current
    try { const result = await getMailboxes(); if (n === connectionSeq.current) setBoxes(result) } catch (e) { if (n === connectionSeq.current) setError(message(e)) }
  }
  async function load(more = false) {
    if (preview || !connected || (more && pageLock.current)) return
    const n = ++seq.current
    pageLock.current = true
    const start = more ? offset : 0
    setLoading(true); setError('')
    if (!more) { setItems([]); setOffset(0); setLoaded(false); setHasMore(false) }
    try {
      const result = await listMails({ mailboxId: boxId || undefined, folder: customId ? undefined : folder, folderId: customId, tagId: tagId || undefined, search: query || undefined, offset: start })
      if (n !== seq.current) return
      setItems(old => more ? [...old, ...result.data.filter(x => !old.some(y => y.id === x.id && y.mailboxId === x.mailboxId))] : result.data)
      const next = start + result.data.length
      setOffset(next); setTotal(result.pagination?.total || 0)
      setHasMore(result.data.length > 0 && (result.pagination ? next < result.pagination.total : result.data.length === LIST_LIMIT)); setLoaded(true)
    } catch (e) { if (n === seq.current) setError(message(e)) } finally { if (n === seq.current) { setLoading(false); pageLock.current = false } }
  }
  useEffect(() => { if (connected && !preview) { void load() } return () => { seq.current++ } }, [connected, boxId, folder, tagId, query, version])
  useEffect(() => { if (connected && !preview && !boxes.length) void refreshBoxes(); return () => { connectionSeq.current++ } }, [connected, version])
  useEffect(() => { if (folderOnly && connected && !preview) void loadCatalog() }, [folderOnly, connected])
  return <NavigationStack preferredColorScheme={appearance}><List navigationTitle={connected ? title : 'Seek Mail'} navigationBarTitleDisplayMode="large" tint={accent} listStyle="insetGroup" refreshable={async () => { await load() }} navigationDestination={{ isPresented: activeMail !== null, onChanged: presented => { if (!presented) setActiveMail(null) }, content: activeMail ? <MailDetail key={`${activeMail.mailboxId}:${activeMail.id}`} id={activeMail.id} sample={activeMail} preview={preview} expectedMailboxId={activeMail.mailboxId} mailboxes={boxes} onBack={() => setActiveMail(null)} onUpdate={updateMail} onDeleted={id => removeFromList(id, activeMail.mailboxId)} /> : <VStack /> }} toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} foregroundStyle={accent} />, primaryAction: folderOnly ? undefined : <Button action={() => { void settings() }} accessibilityLabel="连接与隐私设置"><Image systemName="gearshape" foregroundStyle={accent} /></Button> }}>
    {!connected && folderOnly ? <Section><Notice title="请先连接 Seek Mail" detail="关闭此页，在收件箱的设置中连接后，可查看 Seek Mail 文件夹与搜索。" /></Section> : null}
    {!connected && !folderOnly ? <Section><Notice title="给邮件一点安静" detail="通过官方 API 连接你的 NodeSeek 邮箱。收信、查找、阅读与写信，都留在这个简洁的原生界面里。" symbol="envelope.open.fill" /><Button title="连接邮箱" action={() => { void settings() }} buttonStyle="borderedProminent" frame={{ minHeight: 44 }} /><Text font="caption" foregroundStyle="secondaryLabel" padding={{ vertical: 8 }}>API Key 仅存本机 Keychain · 邮件内容不落盘</Text></Section> : null}
    {!folderOnly ? <Section><NavigationLink title="QQ、Gmail、Outlook 等邮箱" destination={<ExternalAccountsView />} /><Text font="caption" foregroundStyle="secondaryLabel">可独立添加多个账户；凭据留在本机 Keychain</Text></Section> : null}
     {connected ? <Section footer={<Text>{preview ? '界面预览 · 示例数据' : loading ? '同步中…' : loaded ? `已加载 ${items.length}${total ? ' / ' + total : ''} 封 · 下拉刷新` : '下拉同步邮件'}</Text>}>
      <Picker title="邮箱" value={boxId} onChanged={(v: number) => setBoxId(v)} disabled={loading || preview}><Text tag={0}>全部邮箱</Text>{boxes.map(b => { const name = mailboxDisplayName(b); return <Text key={b.id} tag={b.id}>{name !== b.address ? `${name} · ${b.address}` : b.address}</Text> })}</Picker>
      <Picker title="文件夹" value={folder} onChanged={setFolder} disabled={loading || preview}>{folders.map(f => <Text key={f.id} tag={f.id}>{f.title}</Text>)}{customFolders.map(f => <Text key={f.id} tag={'custom:' + f.id}>{f.name}</Text>)}</Picker>
      <Button title={catalogLoading ? '正在读取目录…' : catalogLoaded ? '刷新自定义目录' : '加载自定义文件夹与标签'} action={() => { void loadCatalog() }} disabled={loading || catalogLoading || preview} frame={{ minHeight: 44 }} />
      {catalogError ? <Text font="caption" foregroundStyle="secondaryLabel">{catalogError}</Text> : null}
      {tags.length ? <Picker title="标签" value={tagId} onChanged={(v: number) => setTagId(v)} disabled={loading || preview}><Text tag={0}>全部标签</Text>{tags.map(t => <Text key={t.id} tag={t.id}>{t.name}</Text>)}</Picker> : null}
      {!folderOnly ? <Button title="写邮件" systemImage="square.and.pencil" action={() => { void compose() }} disabled={!boxes.some(b => !b.sendDisabled)} frame={{ minHeight: 44 }} /> : null}
      {!folderOnly ? <NavigationLink title="全局未读与验证码" destination={<UnreadView preview={preview} mailboxes={boxes} onUpdate={updateMail} onDeleted={removeFromList} />} /> : null}
      {!folderOnly ? <NavigationLink title="邮箱管理与存储" destination={<ManagementHome boxes={boxes} preview={preview} onMailboxesChanged={next => { setBoxes(next); setVersion(v => v + 1) }} onCatalogChanged={catalogChanged} />} /> : null}
    </Section> : null}
    {connected ? <Section><HStack spacing={8}><TextField title="搜索邮件" value={search} onChanged={setSearch} onSubmit={() => setQuery(search.trim())} submitLabel="search" textInputAutocapitalization="never" autocorrectionDisabled disabled={loading || preview} /><Button title="搜索" action={() => { const q = search.trim(); if (q === query) void load(); else setQuery(q) }} disabled={loading || preview} frame={{ minHeight: 44 }} /></HStack>{query ? <Button title="清除搜索" action={() => { setSearch(''); setQuery('') }} disabled={loading} /> : null}</Section> : null}
    {loading ? <Section><ProgressView /><Text font="caption" foregroundStyle="secondaryLabel">正在同步…</Text></Section> : null}
    {error ? <ErrorNotice text={error} retry={() => { void load(); void refreshBoxes() }} /> : null}
    {connected && loaded && !loading && !error && !items.length ? <Section><Notice title={query ? '没有搜索结果' : '这里还没有邮件'} detail={query ? '试试其他关键词，或清除搜索。' : '下拉刷新，或切换邮箱与文件夹。'} symbol="tray" /></Section> : null}
    {items.length ? <Section header={<Text>{preview ? '示例收件箱' : query ? '搜索结果' : title}</Text>}>{items.map(mail => <Button key={`${mail.mailboxId}:${mail.id}`} action={() => setActiveMail(mail)} buttonStyle="plain"><HStack spacing={8} frame={{ maxWidth: 'infinity', alignment: 'leading' }} contentShape="rect"><MailRow mail={mail} /><Image systemName="chevron.right" font="caption" foregroundStyle="tertiaryLabel" accessibilityHidden /></HStack></Button>)}</Section> : null}
    {hasMore ? <Section><Button title="加载更多邮件" action={() => { void load(true) }} disabled={loading} frame={{ minHeight: 44 }} /></Section> : null}
    {!connected && !folderOnly ? <Section title="先准备一个 API Key"><Text font="subheadline" foregroundStyle="secondaryLabel">在 seek.li 的开发者控制台创建密钥，至少启用 mailbox:read 和 mail:read。发信、已读和星标可按需追加权限。</Text></Section> : null}
  </List></NavigationStack>
}
